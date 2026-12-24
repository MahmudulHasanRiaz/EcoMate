//! OAuth + provider-connection legs (wave 19): providers /
//! authorize / callback / available / select / pending / complete /
//! discover / connection create+refresh / entity status body.
//! Node evidence: `marketing/oauth/*`, `marketing-connections.
//! service.ts` (create/discover/refreshLongLivedToken),
//! `marketing-entities.service.ts` setEntityStatus, secret-drizzle
//! callbackWrite/localAdAccounts/selectAdAccounts/loadConnection.
//! Token storage only via cipher seam (None = honest 501 after exact
//! pre-checks, before any code exchange burns the auth code).
//! Per-provider micro entitlement gate has no seam here (guard lane
//! owns feature checks) — noted in MARKETING-COVERAGE.md.

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::marketing::{
    self as mkt, MarketingHttp, OAuthApps, OAuthState, ProviderAdAccount,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{MarketingState, assert_provider, provider_entitled, ro, rw, tenant, uuid};
use super::repo;
use crate::inbox::InboxActor;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;
type Actor = Option<Extension<InboxActor>>;

fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp() * 1000
}
fn state_secret() -> Option<String> {
    [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ]
    .into_iter()
    .filter_map(|k| std::env::var(k).ok())
    .find(|v| !v.trim().is_empty())
}
async fn fetch_apps() -> OAuthApps {
    MarketingHttp::new()
        .fetch_apps(
            &std::env::var("PLATFORM_API_URL").unwrap_or_default(),
            &std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default(),
        )
        .await
        .0
}
fn require_provider(param: &str) -> Result<&'static str, ApiError> {
    mkt::resolve_provider(param).ok_or_else(|| {
        ApiError::bad(format!(
            "Unsupported provider \"{param}\". Supported: facebook, google_ads, tiktok"
        ))
    })
}
fn require_configured(apps: &OAuthApps, provider: &str) -> Result<(), ApiError> {
    if mkt::provider_configured(apps, provider) {
        Ok(())
    } else {
        Err(ApiError::bad(format!(
            "{} one-click connect is not configured. Configure it in the EcoMate console (Settings → Marketing attribution), or use manual token connect instead.",
            mkt::provider_label(provider)
        )))
    }
}
fn redirect_uri(provider: &str) -> Result<String, ApiError> {
    let base = std::env::var("PUBLIC_API_BASE_URL").unwrap_or_default();
    let base = base.trim_end_matches('/');
    if !base.to_lowercase().starts_with("https://") {
        return Err(ApiError::bad(
            "Marketing OAuth is not configured (PUBLIC_API_BASE_URL must be an https:// URL)",
        ));
    }
    Ok(format!(
        "{base}/api/marketing-attribution/oauth/{}/callback",
        mkt::callback_segment(provider)
    ))
}
fn unauthorized() -> ApiError {
    ApiError(HttpError::new(401, "Unauthorized"))
}

/// GET oauth/providers — booleans only, fail closed unconfigured.
/// Unentitled providers report unavailable (hidden, Boss rule).
pub async fn providers(ctx: Ctx) -> HandlerResult {
    let mut out = mkt::availability(&fetch_apps().await);
    if let Some(rows) = out.as_array_mut() {
        for row in rows.iter_mut() {
            let provider = row["provider"].as_str().unwrap_or_default().to_string();
            if !provider_entitled(&ctx, &provider) {
                row["configured"] = json!(false);
            }
        }
    }
    Ok(Json(out))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeQuery {
    /// Reconnect target.
    pub reconnect_connection_id: Option<String>,
    /// Admin return URL.
    pub return_to: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartBody {
    /// Admin return URL.
    pub return_to: Option<String>,
    /// Reconnect target.
    pub reconnect_connection_id: Option<Uuid>,
}

async fn authorize_url(
    ctx: &Ctx,
    actor: &Actor,
    provider_param: &str,
    reconnect: Option<String>,
    return_to: Option<String>,
) -> HandlerResult {
    let provider = require_provider(provider_param)?;
    assert_provider(ctx, provider)?;
    let t = tenant(ctx).map_err(|_| unauthorized())?;
    let user_id = actor
        .as_ref()
        .and_then(|Extension(a)| a.user_id.clone())
        .ok_or_else(unauthorized)?;
    if let Some(r) = &return_to
        && !mkt::is_safe_return_to(r)
    {
        return Err(ApiError::bad("returnTo must be an absolute https URL"));
    }
    let apps = fetch_apps().await;
    require_configured(&apps, provider)?;
    let secret = state_secret().ok_or_else(|| ApiError(HttpError::internal()))?;
    let state = mkt::sign_state(
        &OAuthState {
            provider: provider.into(),
            tenant_id: t.to_string(),
            user_id,
            reconnect_connection_id: reconnect,
            return_to,
        },
        &secret,
        &Uuid::new_v4().to_string(),
        now_ms(),
    )
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    let url = mkt::build_authorize_url(provider, &apps, &redirect_uri(provider)?, &state);
    Ok(Json(
        json!({"provider": provider, "authorizeUrl": url, "url": url}),
    ))
}

/// GET oauth/{provider}/authorize
pub async fn authorize(
    ctx: Ctx,
    actor: Actor,
    Path(provider): Path<String>,
    Query(q): Query<AuthorizeQuery>,
) -> HandlerResult {
    authorize_url(
        &ctx,
        &actor,
        &provider,
        q.reconnect_connection_id,
        q.return_to,
    )
    .await
}
/// POST connections/oauth/{platform}/start
pub async fn start(
    ctx: Ctx,
    actor: Actor,
    Path(platform): Path<String>,
    body: Option<Json<StartBody>>,
) -> HandlerResult {
    let dto = body.map(|Json(b)| b).unwrap_or_default();
    authorize_url(
        &ctx,
        &actor,
        &platform,
        dto.reconnect_connection_id.map(|u| u.to_string()),
        dto.return_to,
    )
    .await
}

fn success_html(provider: &str, connection_id: &str, available: usize) -> String {
    let payload = json!({"type": "ecomate-marketing-oauth", "provider": provider,
        "connectionId": connection_id, "availableAccounts": available});
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Connected</title></head>\
         <body style=\"font-family:system-ui;padding:2rem;text-align:center\">\
         <h1>Account connected</h1><p>{available} ad account(s) available to select. \
         You can close this window and return to EcoMate.</p>\
         <script>try{{window.opener&&window.opener.postMessage({payload},'*')}}catch(e){{}}</script>\
         </body></html>"
    )
}
fn declined_html() -> String {
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>Not connected</title></head>\
     <body style=\"font-family:system-ui;padding:2rem;text-align:center\">\
     <h1>Connection not completed</h1><p>No account was connected. \
     You can close this window and try again from EcoMate.</p></body></html>"
        .into()
}
fn html_response(status: StatusCode, body: String) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
        .into_response()
}
fn redirect_with(url: &str, key: &str, value: &str) -> Response {
    let sep = if url.contains('?') { '&' } else { '?' };
    let target = format!("{url}{sep}{key}={}", mkt_urlenc(value));
    (StatusCode::FOUND, [(header::LOCATION, target)]).into_response()
}
fn mkt_urlenc(s: &str) -> String {
    ecomate_integrations::outbound::provider::urlenc(s)
}

#[derive(Debug, Default, Deserialize)]
pub struct CallbackQuery {
    /// Meta/Google auth code.
    pub code: Option<String>,
    /// TikTok auth code.
    pub auth_code: Option<String>,
    /// Signed state.
    pub state: Option<String>,
    /// Provider decline error.
    pub error: Option<String>,
}

/// GET oauth/{provider}/callback — public; tenant/user from signed
/// state only. Exact Node pre-checks, then cipher seam gate.
pub async fn callback(
    State(s): State<MarketingState>,
    Path(provider_param): Path<String>,
    Query(q): Query<CallbackQuery>,
) -> Response {
    match callback_inner(&s, &provider_param, &q).await {
        Ok((provider, connection_id, available, return_to)) => {
            if let Some(r) = return_to.filter(|r| mkt::is_safe_return_to(r)) {
                redirect_with(&r, "pendingId", &connection_id)
            } else {
                html_response(
                    StatusCode::OK,
                    success_html(&provider, &connection_id, available),
                )
            }
        }
        Err(e) => {
            // returnTo honoured only from a verified signed state.
            let verified = q
                .state
                .as_deref()
                .and_then(|st| state_secret().and_then(|k| mkt::verify_state(st, &k, now_ms())));
            if let Some(r) = verified
                .and_then(|st| st.return_to)
                .filter(|r| mkt::is_safe_return_to(r))
            {
                let message = if e.0.status < 500 {
                    e.0.message.as_str().unwrap_or_default().to_string()
                } else {
                    "Authorization was not completed. No account was connected.".into()
                };
                return redirect_with(&r, "oauth_error", &message);
            }
            let status =
                StatusCode::from_u16(e.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            html_response(status, declined_html())
        }
    }
}
async fn callback_inner(
    s: &MarketingState,
    provider_param: &str,
    q: &CallbackQuery,
) -> Result<(String, String, usize, Option<String>), ApiError> {
    let provider = require_provider(provider_param)?;
    let state = q
        .state
        .as_deref()
        .and_then(|st| state_secret().and_then(|k| mkt::verify_state(st, &k, now_ms())))
        .filter(|st| st.provider == provider)
        .ok_or_else(unauthorized)?;
    if q.error.as_deref().is_some_and(|e| !e.is_empty()) {
        return Err(ApiError::bad(
            "Authorization was declined at the provider. No account was connected.",
        ));
    }
    let code = q
        .code
        .clone()
        .filter(|c| !c.is_empty())
        .or_else(|| q.auth_code.clone().filter(|c| !c.is_empty()))
        .ok_or_else(unauthorized)?;
    // Cipher gate before exchange: never burn a single-use code
    // when token storage cannot happen.
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let apps = fetch_apps().await;
    require_configured(&apps, provider)?;
    let http = MarketingHttp::new();
    let tokens = http
        .exchange_code(provider, &apps, &code, &redirect_uri(provider)?)
        .await
        .map_err(|e| {
            ApiError::bad(format!(
                "Could not complete {provider} authorization: {}",
                e.message
            ))
        })?;
    let tenant_id: Uuid = state.tenant_id.parse().map_err(|_| unauthorized())?;
    let access_enc = cipher
        .encrypt(&Value::String(tokens.access_token.clone()))
        .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let refresh_enc = match &tokens.refresh_token {
        Some(r) => Some(
            cipher
                .encrypt(&Value::String(r.clone()))
                .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?,
        ),
        None => None,
    };
    let expiry = tokens
        .expires_in
        .map(|secs| iso_unix(now_ms() / 1000 + secs));
    let reconnect = state.reconnect_connection_id.clone();
    let actor_id = state.user_id.clone();
    let provider_owned = provider.to_string();
    let connection_id = with_tenant(&s.db, tenant_id, rw(), |conn| {
        Box::pin(async move {
            // ensureDefaults (platform registry upsert, Node).
            for (slug, name) in ecomate_domain::marketing::MARKETING_PLATFORMS {
                sqlx::query(
                    "INSERT INTO \"MarketingPlatform\" (id, slug, name, status, \"createdAt\") \
                     VALUES (gen_random_uuid(), $1, $2, 'active', now()) \
                     ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, status='active'",
                )
                .bind(slug)
                .bind(name)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let platform: Option<(Uuid,)> = sqlx::query_as(
                "SELECT id FROM \"MarketingPlatform\" WHERE slug::text=$1",
            )
            .bind(&provider_owned)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((platform_id,)) = platform else {
                return Err(ApiError::bad(format!(
                    "Unsupported provider \"{provider_owned}\""
                )));
            };
            let existing: Option<Uuid> = match &reconnect {
                Some(rid) => {
                    let row: Option<(Uuid,)> = sqlx::query_as(
                        "SELECT id FROM \"MarketingConnection\" WHERE tenant_id=$1::uuid \
                         AND id::text=$2 AND \"platformId\"=$3",
                    )
                    .bind(tenant_id)
                    .bind(rid)
                    .bind(platform_id)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    match row {
                        Some((id,)) => Some(id),
                        None => {
                            return Err(ApiError::bad(
                                "The connection to reconnect was not found. Start a new connect instead.",
                            ));
                        }
                    }
                }
                None => None,
            };
            let connection_id = if let Some(id) = existing {
                sqlx::query(
                    "UPDATE \"MarketingConnection\" SET \"providerUserId\"=$3, \
                     \"providerBusinessId\"=$4, \"accessTokenEnc\"=$5, \
                     \"refreshTokenEnc\"=$6, \"tokenType\"=$7, \
                     \"tokenExpiry\"=$8::timestamptz, status='connected', \
                     \"lastError\"=NULL, \"updatedAt\"=now() \
                     WHERE tenant_id=$1::uuid AND id=$2",
                )
                .bind(tenant_id)
                .bind(id)
                .bind(tokens.provider_user_id.as_deref())
                .bind(tokens.provider_business_id.as_deref())
                .bind(&access_enc)
                .bind(refresh_enc.as_deref())
                .bind(&tokens.token_type)
                .bind(expiry.as_deref())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                id
            } else {
                let id = Uuid::new_v4();
                sqlx::query(
                    "INSERT INTO \"MarketingConnection\" (tenant_id, id, \"platformId\", \
                     \"providerUserId\", \"providerBusinessId\", \"accessTokenEnc\", \
                     \"refreshTokenEnc\", \"tokenType\", \"tokenExpiry\", status, \
                     \"lastError\", \"createdAt\", \"updatedAt\") \
                     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, \
                     'connected', NULL, now(), now())",
                )
                .bind(tenant_id)
                .bind(id)
                .bind(platform_id)
                .bind(tokens.provider_user_id.as_deref())
                .bind(tokens.provider_business_id.as_deref())
                .bind(&access_enc)
                .bind(refresh_enc.as_deref())
                .bind(&tokens.token_type)
                .bind(expiry.as_deref())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                id
            };
            sqlx::query(
                "INSERT INTO \"MarketingAuditLog\" (tenant_id, id, action, \"entityType\", \
                 \"entityId\", \"actorId\", metadata, \"createdAt\") \
                 VALUES ($1::uuid, gen_random_uuid(), $2, 'connection', $3, $4, $5, now())",
            )
            .bind(tenant_id)
            .bind(if existing.is_some() {
                "connection.oauth_reconnect"
            } else {
                "connection.oauth_create"
            })
            .bind(connection_id.to_string())
            .bind(&actor_id)
            .bind(json!({"provider": provider_owned}))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(connection_id)
        })
    })
    .await?;
    // Listing failure must not lose the connection (Node).
    let available = http
        .list_ad_accounts(
            provider,
            &apps,
            &tokens.access_token,
            &tokens.advertiser_ids,
        )
        .await
        .map(|a| a.len())
        .unwrap_or(0);
    Ok((
        provider.into(),
        connection_id.to_string(),
        available,
        state.return_to,
    ))
}
fn iso_unix(secs: i64) -> String {
    time::OffsetDateTime::from_unix_timestamp(secs)
        .map(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

/// Loaded connection secret (internal only, never returned).
struct LoadedConnection {
    id: Uuid,
    provider: &'static str,
    access_token: String,
}
async fn load_connection(
    s: &MarketingState,
    t: Uuid,
    connection_id: Uuid,
) -> Result<(LoadedConnection, OAuthApps), ApiError> {
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT c.status::text, c.\"accessTokenEnc\", p.slug::text \
                 FROM \"MarketingConnection\" c \
                 LEFT JOIN \"MarketingPlatform\" p ON p.id=c.\"platformId\" \
                 WHERE c.tenant_id=$1::uuid AND c.id=$2",
            )
            .bind(t)
            .bind(connection_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row)
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found_msg("Connection not found"))?;
    let (status, blob, slug) = row;
    let slug = slug.unwrap_or_default();
    let Some(provider) = mkt::resolve_provider(&slug).filter(|p| *p == slug) else {
        return Err(ApiError::bad(format!(
            "OAuth account selection is not available for \"{slug}\" connections"
        )));
    };
    if status != "connected" || blob.as_deref().is_none_or(|b| b.is_empty()) {
        return Err(ApiError::bad(
            "Connection is not active. Reconnect the account first.",
        ));
    }
    let apps = fetch_apps().await;
    require_configured(&apps, provider)?;
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
    let plain = cipher
        .decrypt(blob.as_deref().unwrap_or_default())
        .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
    let access_token = plain
        .as_str()
        .or_else(|| plain.get("accessToken").and_then(Value::as_str))
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("Connection is not active. Reconnect the account first."))?;
    Ok((
        LoadedConnection {
            id: connection_id,
            provider,
            access_token,
        },
        apps,
    ))
}
fn provider_failure(provider: &str, e: mkt::OAuthError) -> ApiError {
    if e.reconnect_required {
        ApiError::bad(format!(
            "The {provider} authorization has expired or was revoked. Reconnect the account."
        ))
    } else {
        ApiError::bad(format!(
            "Failed to list {provider} ad accounts: {}",
            e.message
        ))
    }
}
#[allow(clippy::type_complexity)]
async fn available_accounts(
    s: &MarketingState,
    t: Uuid,
    connection_id: Uuid,
) -> Result<Value, ApiError> {
    let (conn, apps) = load_connection(s, t, connection_id).await?;
    let accounts = MarketingHttp::new()
        .list_ad_accounts(conn.provider, &apps, &conn.access_token, &[])
        .await
        .map_err(|e| provider_failure(conn.provider, e))?;
    let ids: Vec<String> = accounts
        .iter()
        .map(|a| a.provider_account_id.clone())
        .collect();
    let local = with_tenant(&s.db, t, ro(), |db| {
        Box::pin(async move {
            let rows: Vec<(String, Option<Uuid>, bool, Option<String>, Option<String>)> =
                sqlx::query_as(
                    "SELECT a.\"providerAccountId\", a.\"connectionId\", a.\"isActive\", \
                     a.status, c.status::text FROM \"AdAccount\" a \
                     LEFT JOIN \"MarketingConnection\" c \
                       ON c.id=a.\"connectionId\" AND c.tenant_id=$1::uuid \
                     WHERE a.tenant_id=$1::uuid AND a.\"providerAccountId\" = ANY($2)",
                )
                .bind(t)
                .bind(&ids)
                .fetch_all(&mut *db)
                .await
                .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await?;
    let annotated: Vec<Value> = accounts
        .iter()
        .map(|a| {
            let existing = local.iter().find(|r| r.0 == a.provider_account_id);
            let state = match existing {
                None => "new",
                Some(r)
                    if r.2
                        && r.3.as_deref() != Some("DISCONNECTED")
                        && r.4.as_deref() == Some("connected") =>
                {
                    "connected"
                }
                Some(_) => "disconnected",
            };
            let mut v = a.to_json();
            v["existingState"] = json!(state);
            v["canReEnable"] = json!(state == "disconnected");
            v["connectedHere"] =
                json!(state == "connected" && existing.and_then(|r| r.1) == Some(conn.id));
            v["connectedElsewhere"] =
                json!(state == "connected" && existing.is_some_and(|r| r.1 != Some(conn.id)));
            v
        })
        .collect();
    Ok(json!({
        "connectionId": conn.id, "provider": conn.provider, "accounts": annotated,
    }))
}
/// GET oauth/connections/{id}/available-ad-accounts
pub async fn available(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = available_accounts(&s, t, uuid(&id)?).await?;
    assert_provider(&ctx, out["provider"].as_str().unwrap_or_default())?;
    Ok(Json(out))
}
/// GET connections/oauth/pending/{id}
pub async fn pending(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = available_accounts(&s, t, uuid(&id)?).await?;
    let accounts: Vec<Value> = out["accounts"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut a| {
            a["alreadyConnected"] = json!(a["existingState"] == json!("connected"));
            a
        })
        .collect();
    Ok(Json(json!({
        "pendingId": out["connectionId"], "connectionId": out["connectionId"],
        "platform": out["provider"], "provider": out["provider"],
        "expiresAt": null, "accounts": accounts,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectBody {
    /// Provider account ids (1-250, each <=64).
    pub provider_account_ids: Vec<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteBody {
    /// Pending connection id.
    pub pending_id: Uuid,
    /// Provider account ids.
    pub account_ids: Vec<String>,
}
fn validate_ids(ids: &[String]) -> Result<(), ApiError> {
    if ids.is_empty() {
        return Err(ApiError::bad("Select at least one ad account"));
    }
    if ids.len() > 250 || ids.iter().any(|i| i.chars().count() > 64) {
        return Err(ApiError::bad("Validation failed"));
    }
    Ok(())
}
#[allow(clippy::type_complexity)]
async fn select_accounts(
    s: &MarketingState,
    ctx: &Ctx,
    t: Uuid,
    connection_id: Uuid,
    ids: &[String],
    actor_id: Option<String>,
) -> Result<Value, ApiError> {
    validate_ids(ids)?;
    let (conn, apps) = load_connection(s, t, connection_id).await?;
    assert_provider(ctx, conn.provider)?;
    let accounts = MarketingHttp::new()
        .list_ad_accounts(conn.provider, &apps, &conn.access_token, &[])
        .await
        .map_err(|e| provider_failure(conn.provider, e))?;
    let mut seen = HashSet::new();
    let mut candidates: Vec<ProviderAdAccount> = vec![];
    let mut skipped: Vec<Value> = vec![];
    for id in ids {
        if !seen.insert(id.clone()) {
            continue;
        }
        match accounts.iter().find(|a| &a.provider_account_id == id) {
            None => skipped.push(json!({"providerAccountId": id,
                "reason": "not accessible with this connection"})),
            Some(a) if a.currency.is_none() => skipped.push(json!({
                "providerAccountId": id, "reason": "provider returned no currency"})),
            Some(a) => candidates.push(a.clone()),
        }
    }
    let provider = conn.provider;
    with_tenant(&s.db, t, rw(), |db| {
        Box::pin(async move {
            sqlx::query(
                "SELECT pg_advisory_xact_lock(hashtext($1), hashtext('marketing-oauth-select'))",
            )
            .bind(t.to_string())
            .execute(&mut *db)
            .await
            .map_err(repo::db_err)?;
            let mut connected: Vec<Value> = vec![];
            let mut re_enabled: Vec<Value> = vec![];
            for acc in &candidates {
                let existing: Option<(Uuid, Option<Uuid>, bool, Option<String>, Option<String>)> =
                    sqlx::query_as(
                        "SELECT a.id, a.\"connectionId\", a.\"isActive\", a.status, \
                         c.status::text FROM \"AdAccount\" a \
                         LEFT JOIN \"MarketingConnection\" c \
                           ON c.id=a.\"connectionId\" AND c.tenant_id=$1::uuid \
                         WHERE a.tenant_id=$1::uuid AND a.\"providerAccountId\"=$2 \
                         FOR UPDATE OF a",
                    )
                    .bind(t)
                    .bind(&acc.provider_account_id)
                    .fetch_optional(&mut *db)
                    .await
                    .map_err(repo::db_err)?;
                if let Some((aid, aconn, active, status, conn_status)) = existing {
                    let disconnected = !active
                        || status.as_deref() == Some("DISCONNECTED")
                        || conn_status.as_deref() != Some("connected");
                    if disconnected || aconn == Some(connection_id) {
                        let row: (Value,) = sqlx::query_as(
                            "UPDATE \"AdAccount\" SET \"connectionId\"=$3, name=$4, \
                             status=$5, \"isActive\"=true, \"updatedAt\"=now() \
                             WHERE tenant_id=$1::uuid AND id=$2 \
                             RETURNING row_to_json(\"AdAccount\")",
                        )
                        .bind(t)
                        .bind(aid)
                        .bind(connection_id)
                        .bind(&acc.name)
                        .bind(&acc.status)
                        .fetch_one(&mut *db)
                        .await
                        .map_err(repo::db_err)?;
                        connected.push(row.0.clone());
                        if disconnected {
                            re_enabled.push(row.0);
                        }
                    } else {
                        skipped.push(json!({"providerAccountId": acc.provider_account_id,
                            "reason": "already connected", "existingState": "connected"}));
                    }
                    continue;
                }
                let row: (Value,) = sqlx::query_as(
                    "INSERT INTO \"AdAccount\" (tenant_id, id, \"connectionId\", \
                     \"providerAccountId\", name, currency, timezone, status, \
                     \"isActive\", \"createdAt\", \"updatedAt\") \
                     VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, $7, \
                     true, now(), now()) RETURNING row_to_json(\"AdAccount\")",
                )
                .bind(t)
                .bind(connection_id)
                .bind(&acc.provider_account_id)
                .bind(&acc.name)
                .bind(acc.currency.as_deref())
                .bind(acc.timezone.as_deref())
                .bind(&acc.status)
                .fetch_one(&mut *db)
                .await
                .map_err(repo::db_err)?;
                connected.push(row.0);
            }
            sqlx::query(
                "INSERT INTO \"MarketingAuditLog\" (tenant_id, id, action, \"entityType\", \
                 \"entityId\", \"actorId\", metadata, \"createdAt\") \
                 VALUES ($1::uuid, gen_random_uuid(), 'ad_account.oauth_select', \
                 'connection', $2, $3, $4, now())",
            )
            .bind(t)
            .bind(connection_id.to_string())
            .bind(actor_id.as_deref())
            .bind(json!({"provider": provider, "connected": connected.len(),
                "reEnabled": re_enabled.len(), "skipped": skipped.len()}))
            .execute(&mut *db)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(json!({
                "connected": connected, "reEnabled": re_enabled, "skipped": skipped,
            }))
        })
    })
    .await
}
/// POST oauth/connections/{id}/ad-accounts/select
pub async fn select(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Actor,
    Path(id): Path<String>,
    Json(dto): Json<SelectBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let actor_id = actor.and_then(|Extension(a)| a.user_id);
    Ok(Json(
        select_accounts(&s, &ctx, t, uuid(&id)?, &dto.provider_account_ids, actor_id).await?,
    ))
}
/// POST connections/oauth/complete
pub async fn complete(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Actor,
    Json(dto): Json<CompleteBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let actor_id = actor.and_then(|Extension(a)| a.user_id);
    let result = select_accounts(&s, &ctx, t, dto.pending_id, &dto.account_ids, actor_id).await?;
    let connected = result["connected"].as_array().map(Vec::len).unwrap_or(0);
    let skipped = result["skipped"].as_array().cloned().unwrap_or_default();
    if connected == 0 && !skipped.is_empty() {
        let detail = skipped
            .iter()
            .map(|x| {
                format!(
                    "{} ({})",
                    x["providerAccountId"].as_str().unwrap_or_default(),
                    x["reason"].as_str().unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join("; ");
        return Err(ApiError::bad(format!(
            "No ad accounts could be connected: {detail}"
        )));
    }
    let mut out = json!({"connectionId": dto.pending_id});
    if let (Some(o), Some(r)) = (out.as_object_mut(), result.as_object()) {
        o.extend(r.clone());
    }
    Ok(Json(out))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverBody {
    /// Connection id.
    pub connection_id: Uuid,
}
/// POST ad-accounts/discover — provider list -> create missing
/// (skip other-connection / no-currency), Node discover shape.
pub async fn discover(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Actor,
    Json(dto): Json<DiscoverBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let (conn, apps) = load_connection(&s, t, dto.connection_id).await?;
    assert_provider(&ctx, conn.provider)?;
    let accounts = MarketingHttp::new()
        .list_ad_accounts(conn.provider, &apps, &conn.access_token, &[])
        .await
        .map_err(|e| ApiError::bad(format!("Failed to list ad accounts: {}", e.message)))?;
    let actor_id = actor.and_then(|Extension(a)| a.user_id);
    let results = with_tenant(&s.db, t, rw(), |db| {
        Box::pin(async move {
            let mut results: Vec<Value> = vec![];
            for acc in &accounts {
                if acc.currency.is_none() {
                    continue;
                }
                let existing: Option<(Uuid, Option<Uuid>)> = sqlx::query_as(
                    "SELECT id, \"connectionId\" FROM \"AdAccount\" \
                     WHERE tenant_id=$1::uuid AND \"providerAccountId\"=$2",
                )
                .bind(t)
                .bind(&acc.provider_account_id)
                .fetch_optional(&mut *db)
                .await
                .map_err(repo::db_err)?;
                match existing {
                    Some((_, Some(c))) if c != dto.connection_id => continue,
                    Some((aid, _)) => {
                        let row: (Value,) = sqlx::query_as(
                            "SELECT row_to_json(a) FROM \"AdAccount\" a \
                             WHERE a.tenant_id=$1::uuid AND a.id=$2",
                        )
                        .bind(t)
                        .bind(aid)
                        .fetch_one(&mut *db)
                        .await
                        .map_err(repo::db_err)?;
                        results.push(row.0);
                    }
                    None => {
                        let row: (Value,) = sqlx::query_as(
                            "INSERT INTO \"AdAccount\" (tenant_id, id, \"connectionId\", \
                             \"providerAccountId\", name, currency, timezone, status, \
                             \"isActive\", \"createdAt\", \"updatedAt\") \
                             VALUES ($1::uuid, gen_random_uuid(), $2, $3, $4, $5, $6, \
                             $7, true, now(), now()) RETURNING row_to_json(\"AdAccount\")",
                        )
                        .bind(t)
                        .bind(dto.connection_id)
                        .bind(&acc.provider_account_id)
                        .bind(&acc.name)
                        .bind(acc.currency.as_deref())
                        .bind(acc.timezone.as_deref())
                        .bind(&acc.status)
                        .fetch_one(&mut *db)
                        .await
                        .map_err(repo::db_err)?;
                        results.push(row.0);
                    }
                }
            }
            let _ = &actor_id;
            Ok::<_, ApiError>(results)
        })
    })
    .await?;
    Ok(Json(
        json!({"discovered": results.len(), "adAccounts": results}),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConnectionBody {
    /// Platform slug.
    pub provider: String,
    /// Display name (no column; Node ignores on create).
    pub name: Option<String>,
    /// Manual access token (validated, never stored plaintext).
    pub access_token: String,
    /// Manual refresh token.
    pub refresh_token: Option<String>,
    /// Token expiry.
    pub token_expiry: Option<String>,
    /// Client provider user id (never trusted; validation wins).
    pub provider_user_id: Option<String>,
}
/// POST connections — manual token connect (Meta adapter only;
/// Google/TikTok/LinkedIn = Node manual-not-available 400).
pub async fn create_connection(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Actor,
    Json(dto): Json<CreateConnectionBody>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    assert_provider(&ctx, &dto.provider)?;
    if dto.provider.is_empty() || dto.provider.chars().count() > 64 || dto.access_token.is_empty() {
        return Err(ApiError::bad("Validation failed"));
    }
    let _ = (&dto.name, &dto.provider_user_id);
    let provider_slug = dto.provider.clone();
    let platform = with_tenant(&s.db, t, ro(), |db| {
        Box::pin(async move {
            for (slug, name) in ecomate_domain::marketing::MARKETING_PLATFORMS {
                sqlx::query(
                    "INSERT INTO \"MarketingPlatform\" (id, slug, name, status, \"createdAt\") \
                     VALUES (gen_random_uuid(), $1, $2, 'active', now()) \
                     ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, status='active'",
                )
                .bind(slug)
                .bind(name)
                .execute(&mut *db)
                .await
                .map_err(repo::db_err)?;
            }
            let row: Option<(Uuid,)> =
                sqlx::query_as("SELECT id FROM \"MarketingPlatform\" WHERE slug::text=$1")
                    .bind(&provider_slug)
                    .fetch_optional(&mut *db)
                    .await
                    .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    let Some(platform_id) = platform else {
        let supported = ecomate_domain::marketing::MARKETING_PLATFORMS
            .iter()
            .map(|p| p.0)
            .collect::<Vec<_>>()
            .join(", ");
        return Err(ApiError::bad(format!(
            "Unsupported provider \"{}\". Supported: {supported}",
            dto.provider
        )));
    };
    if dto.provider != "facebook" {
        return Err(ApiError::bad(format!(
            "Manual token connect is not available for \"{}\". Use one-click OAuth connect instead.",
            dto.provider
        )));
    }
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential encrypt seam not wired"))?;
    // Token ALWAYS validated with provider (Node).
    let provider = s
        .provider
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("marketing provider client not wired"))?;
    let me = provider
        .meta_me(&dto.access_token)
        .await
        .map_err(|e| ApiError::bad(format!("Token validation failed: {}", e.0)))?;
    let provider_user_id = me
        .get("id")
        .and_then(|v| match v {
            Value::String(x) => Some(x.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
        .ok_or_else(|| ApiError::bad("Token validation failed: provider rejected the token"))?;
    let access_enc = cipher
        .encrypt(&Value::String(dto.access_token.clone()))
        .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let refresh_enc = match &dto.refresh_token {
        Some(r) => Some(
            cipher
                .encrypt(&Value::String(r.clone()))
                .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?,
        ),
        None => None,
    };
    let actor_id = actor.and_then(|Extension(a)| a.user_id);
    let row = with_tenant(&s.db, t, rw(), |db| {
        Box::pin(async move {
            let id = Uuid::new_v4();
            let row: (Value,) = sqlx::query_as(
                "INSERT INTO \"MarketingConnection\" (tenant_id, id, \"platformId\", \
                 \"providerUserId\", \"accessTokenEnc\", \"refreshTokenEnc\", \
                 \"tokenExpiry\", status, \"createdAt\", \"updatedAt\") \
                 VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::timestamptz, \
                 'connected', now(), now()) RETURNING row_to_json(\"MarketingConnection\")",
            )
            .bind(t)
            .bind(id)
            .bind(platform_id)
            .bind(&provider_user_id)
            .bind(&access_enc)
            .bind(refresh_enc.as_deref())
            .bind(dto.token_expiry.as_deref())
            .fetch_one(&mut *db)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                "INSERT INTO \"MarketingAuditLog\" (tenant_id, id, action, \"entityType\", \
                 \"entityId\", \"actorId\", metadata, \"createdAt\") \
                 VALUES ($1::uuid, gen_random_uuid(), 'connection.create', \
                 'connection', $2, $3, $4, now())",
            )
            .bind(t)
            .bind(id.to_string())
            .bind(actor_id.as_deref())
            .bind(json!({"provider": dto.provider}))
            .execute(&mut *db)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(repo::sanitize(row)))
}

/// POST connections/{id}/refresh — Node refreshLongLivedToken:
/// console apps first, Meta SystemSetting fallback, else null.
pub async fn refresh_connection(
    State(s): State<MarketingState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let cid = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |db| {
        Box::pin(async move {
            let row: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT c.\"accessTokenEnc\", c.\"refreshTokenEnc\", p.slug::text \
                     FROM \"MarketingConnection\" c \
                     LEFT JOIN \"MarketingPlatform\" p ON p.id=c.\"platformId\" \
                     WHERE c.tenant_id=$1::uuid AND c.id=$2",
            )
            .bind(t)
            .bind(cid)
            .fetch_optional(&mut *db)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row)
        })
    })
    .await?;
    let Some((blob, refresh_blob, slug)) = row else {
        return Ok(Json(Value::Null));
    };
    if blob.as_deref().is_none_or(|b| b.is_empty()) {
        return Ok(Json(Value::Null));
    }
    let slug = slug.unwrap_or_default();
    assert_provider(&ctx, &slug)?;
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
    let decrypt = |b: &str| -> Result<String, ApiError> {
        let plain = cipher
            .decrypt(b)
            .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
        plain
            .as_str()
            .or_else(|| plain.get("accessToken").and_then(Value::as_str))
            .map(str::to_string)
            .ok_or_else(|| ApiError::bad("Marketing connection token not configured"))
    };
    let access = decrypt(blob.as_deref().unwrap_or_default())?;
    let refresh = match &refresh_blob {
        Some(b) if !b.is_empty() => Some(decrypt(b)?),
        _ => None,
    };
    let http = MarketingHttp::new();
    let apps = fetch_apps().await;
    let result = if mkt::is_oauth_provider(&slug) && mkt::provider_configured(&apps, &slug) {
        match http
            .refresh_token(&slug, &apps, &access, refresh.as_deref())
            .await
        {
            Ok(Some(r)) => Some(r),
            Ok(None) => {
                // Non-expiring: return current sanitized row (Node).
                let row = with_tenant(&s.db, t, ro(), |db| {
                    Box::pin(async move { repo::one(db, t, "MarketingConnection", cid).await })
                })
                .await?;
                return Ok(Json(row.map(repo::sanitize).unwrap_or(Value::Null)));
            }
            Err(_) => return Ok(Json(Value::Null)),
        }
    } else if slug == "facebook" {
        // Legacy per-tenant SystemSetting fallback (Node).
        let settings = with_tenant(&s.db, t, ro(), |db| {
            Box::pin(async move {
                let rows: Vec<(String, Value)> = sqlx::query_as(
                    "SELECT key, value FROM \"SystemSetting\" WHERE tenant_id=$1::uuid \
                     AND key IN ('marketing_app_id', 'marketing_app_secret')",
                )
                .bind(t)
                .fetch_all(&mut *db)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(rows)
            })
        })
        .await?;
        let get = |k: &str| {
            settings
                .iter()
                .find(|r| r.0 == k)
                .and_then(|r| r.1.as_str())
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let (Some(app_id), Some(app_secret)) =
            (get("marketing_app_id"), get("marketing_app_secret"))
        else {
            return Ok(Json(Value::Null));
        };
        let fallback = OAuthApps {
            fb_enabled: true,
            fb_app_id: Some(app_id),
            fb_app_secret: Some(app_secret),
            ..OAuthApps::default()
        };
        match http
            .refresh_token("facebook", &fallback, &access, None)
            .await
        {
            Ok(r) => r.map(|mut r| {
                r.refresh_token = refresh.clone();
                r
            }),
            Err(_) => None,
        }
    } else {
        return Ok(Json(Value::Null));
    };
    let Some(result) = result.filter(|r| !r.access_token.is_empty()) else {
        return Ok(Json(Value::Null));
    };
    let access_enc = cipher
        .encrypt(&Value::String(result.access_token.clone()))
        .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let refresh_enc = match &result.refresh_token {
        Some(r) => Some(
            cipher
                .encrypt(&Value::String(r.clone()))
                .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?,
        ),
        None => refresh_blob.clone(),
    };
    let expiry = result
        .expires_in
        .map(|secs| iso_unix(now_ms() / 1000 + secs));
    let row = with_tenant(&s.db, t, rw(), |db| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                "UPDATE \"MarketingConnection\" SET \"accessTokenEnc\"=$3, \
                 \"refreshTokenEnc\"=$4, \"tokenExpiry\"=$5::timestamptz, \
                 status='connected', \"lastError\"=NULL, \"updatedAt\"=now() \
                 WHERE tenant_id=$1::uuid AND id=$2 \
                 RETURNING row_to_json(\"MarketingConnection\")",
            )
            .bind(t)
            .bind(cid)
            .bind(&access_enc)
            .bind(refresh_enc.as_deref())
            .bind(expiry.as_deref())
            .fetch_optional(&mut *db)
            .await
            .map_err(repo::db_err)?;
            if row.is_some() {
                sqlx::query(
                    "INSERT INTO \"MarketingAuditLog\" (tenant_id, id, action, \
                     \"entityType\", \"entityId\", \"actorId\", metadata, \"createdAt\") \
                     VALUES ($1::uuid, gen_random_uuid(), 'connection.token_refresh', \
                     'connection', $2, NULL, $3, now())",
                )
                .bind(t)
                .bind(cid.to_string())
                .bind(json!({"provider": slug}))
                .execute(&mut *db)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    Ok(Json(row.map(repo::sanitize).unwrap_or(Value::Null)))
}

#[derive(Debug, Deserialize)]
pub struct StatusBody {
    /// ACTIVE | PAUSED (Node SetEntityStatusDto @IsIn).
    pub status: String,
}
/// POST campaigns/ad-sets/ads {id}/status {status} — claim flip,
/// Meta send via meta_set_status, revert on failure, audit.
pub async fn entity_status_body(
    State(s): State<MarketingState>,
    ctx: Ctx,
    actor: Actor,
    Path(id): Path<String>,
    level: &'static str,
    Json(dto): Json<StatusBody>,
) -> HandlerResult {
    if dto.status != "ACTIVE" && dto.status != "PAUSED" {
        return Err(ApiError::bad(
            "status must be one of the following values: ACTIVE, PAUSED",
        ));
    }
    let status: &'static str = if dto.status == "ACTIVE" {
        "ACTIVE"
    } else {
        "PAUSED"
    };
    super::handlers_provider::set_entity_status(
        &s,
        &ctx,
        actor.and_then(|Extension(a)| a.user_id),
        &id,
        level,
        status,
    )
    .await
}
