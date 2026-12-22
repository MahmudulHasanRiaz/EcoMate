//! One-click store OAuth (wave 19a): Shopify authorize/callback +
//! Woo wc-auth authorize/callback/return. Node: stores/oauth/*.
//! State = HMAC-signed payload (15 min), Shopify callback query
//! HMAC + 24h timestamp, code exchange expiring=1. Credentials
//! persist ONLY via cipher seam: cipher None = honest 501 BEFORE
//! code exchange (Shopify code not burned; Woo keys will be
//! revoked by Woo on non-200 — named consequence, never fake 200).
//! Gaps: console-configured Shopify app (env fallback only, Node
//! legacy path), per-provider entitlement/limit gates (guard lane),
//! platform binding claim, webhook ensure after probe.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_domain::stores::{identity_fingerprint, normalise_domain};
use ecomate_integrations::outbound::store::{
    OAUTH_STATE_TTL_MS, OAuthState, ShopifyStore, install_timestamp_fresh, new_nonce,
    oauth_declined_html, oauth_success_html, shopify_authorize_url, sign_oauth_state,
    verify_oauth_state, verify_shopify_install_hmac, woo_authorize_url,
};
use serde_json::{Value, json};

use super::dto::ApiError;
use super::handlers::{StoresState, rw, tenant};
use super::handlers_provider::{load_store_secrets, probe_store, record_probe};
use super::repo;
use crate::tenant_middleware::TenantContext;

type Ctx = Option<Extension<TenantContext>>;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default().trim().to_string()
}
fn state_secret() -> Result<String, ApiError> {
    for name in [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ] {
        let v = env(name);
        if !v.is_empty() {
            return Ok(v);
        }
    }
    Err(ApiError(HttpError::internal()))
}
fn callback_base() -> Result<String, ApiError> {
    let base = env("PUBLIC_API_BASE_URL").trim_end_matches('/').to_string();
    if !base.to_lowercase().starts_with("https://") {
        return Err(ApiError::bad(
            "Webhook callback base URL is not configured (PUBLIC_API_BASE_URL must be an https:// URL)",
        ));
    }
    Ok(base)
}
fn shopify_app() -> Result<(String, String), ApiError> {
    let (id, secret) = (
        env("SHOPIFY_OAUTH_CLIENT_ID"),
        env("SHOPIFY_OAUTH_CLIENT_SECRET"),
    );
    if id.is_empty() || secret.is_empty() {
        return Err(ApiError::bad(
            "Shopify one-click connect is not configured (SHOPIFY_OAUTH_CLIENT_ID / SHOPIFY_OAUTH_CLIENT_SECRET). Use manual Client ID + Secret connect instead.",
        ));
    }
    Ok((id, secret))
}
fn now_ms() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp() * 1000
}
fn unauthorized() -> ApiError {
    ApiError(HttpError::unauthorized("Unauthorized"))
}
fn html(body: String) -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
        .into_response()
}
fn make_state(
    provider: &str,
    tenant_id: uuid::Uuid,
    shop: Option<String>,
    store_url: Option<String>,
    name: Option<&str>,
) -> Result<String, ApiError> {
    Ok(sign_oauth_state(
        &OAuthState {
            provider: provider.into(),
            tenant_id: tenant_id.to_string(),
            shop,
            store_url,
            name: name
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(str::to_string),
            nonce: new_nonce(),
            exp: now_ms() + OAUTH_STATE_TTL_MS,
        },
        &state_secret()?,
    ))
}

/// GET /api/stores/oauth/shopify/authorize?shop=&name=
pub async fn shopify_authorize(
    State(_s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let (client_id, _secret) = shopify_app()?;
    let domain = normalise_domain(q.get("shop").map(String::as_str))
        .ok_or_else(|| ApiError::bad("A shop domain is required (e.g. my-shop.myshopify.com)"))?;
    let t = tenant(&ctx).map_err(|_| unauthorized())?;
    let state = make_state(
        "shopify",
        t,
        Some(domain.clone()),
        None,
        q.get("name").map(String::as_str),
    )?;
    let redirect = format!("{}/api/stores/oauth/shopify/callback", callback_base()?);
    Ok(Json(json!({"authorizeUrl":
        shopify_authorize_url(&domain, &client_id, &redirect, &state)})))
}

/// GET /api/stores/oauth/woocommerce/authorize?storeUrl=&name=
pub async fn woo_authorize(
    State(_s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let raw = q.get("storeUrl").cloned().unwrap_or_default();
    let raw = raw.trim();
    if !raw.to_lowercase().starts_with("https://") {
        return Err(ApiError::bad(
            "A store URL starting with https:// is required",
        ));
    }
    // Origin only (Node new URL(raw).origin).
    let after = &raw["https://".len()..];
    let host = after.split(['/', '?', '#']).next().unwrap_or_default();
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err(ApiError::bad("A valid https:// store URL is required"));
    }
    let base = format!("https://{host}");
    let t = tenant(&ctx).map_err(|_| unauthorized())?;
    let state = make_state(
        "woocommerce",
        t,
        None,
        Some(base.clone()),
        q.get("name").map(String::as_str),
    )?;
    let cb = callback_base()?;
    let return_url = format!("{cb}/api/stores/oauth/woocommerce/return?state={state}");
    let callback_url = format!("{cb}/api/stores/oauth/woocommerce/callback?state={state}");
    Ok(Json(json!({"authorizeUrl":
        woo_authorize_url(&base, &t.to_string(), &return_url, &callback_url)})))
}

/// Create or re-auth store row + credential blob (cipher required).
/// Returns (store_id, store_name).
async fn connect_or_reconnect(
    s: &StoresState,
    t: uuid::Uuid,
    kind: &str,
    name: &str,
    domain: &str,
    credentials: &Value,
) -> Result<(uuid::Uuid, String), ApiError> {
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential encrypt seam not wired"))?;
    let enc = cipher
        .encrypt(credentials)
        .map_err(|_| ApiError(HttpError::internal()))?;
    let fingerprint = identity_fingerprint(kind, None, Some(domain));
    let domain_norm = normalise_domain(Some(domain));
    let (kind, name) = (kind.to_string(), name.to_string());
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing: Option<(uuid::Uuid, String)> = sqlx::query_as(
                r#"SELECT id, name FROM "Store"
                   WHERE tenant_id=$1::uuid AND "identityFingerprint"=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&fingerprint)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let (store_id, store_name) = match existing {
                Some((id, existing_name)) => (id, existing_name),
                None => {
                    let id = uuid::Uuid::new_v4();
                    sqlx::query(
                        r#"INSERT INTO "Store" (id, tenant_id, kind, name,
                             "domainNormalised", "identityFingerprint",
                             status, "healthState", "autoSyncEnabled",
                             settings, "createdAt", "updatedAt")
                           VALUES ($1,$2::uuid,$3::text,$4,$5,$6,'PENDING',
                             'UNKNOWN',true,'{}'::jsonb,now(),now())"#,
                    )
                    .bind(id)
                    .bind(t)
                    .bind(&kind)
                    .bind(&name)
                    .bind(&domain_norm)
                    .bind(&fingerprint)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    (id, name.clone())
                }
            };
            sqlx::query(
                r#"INSERT INTO "StoreCredential" (id, tenant_id, "storeId",
                     "credentialsEnc", "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,now(),now())"#,
            )
            .bind(t)
            .bind(store_id)
            .bind(enc)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((store_id, store_name))
        })
    })
    .await?;
    // Best-effort probe → CONNECTED (Node probeToConnected).
    if let Ok((store, secrets)) = load_store_secrets(s, t, out.0, None).await {
        let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
        if let Ok(result) = probe_store(kind_of(&store), &secrets, &settings).await {
            let _ = record_probe(s, t, out.0, &store, &result).await;
        }
    }
    Ok(out)
}
fn kind_of(store: &Value) -> &str {
    store
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default()
}
fn require_cipher(s: &StoresState) -> Result<(), ApiError> {
    if s.cipher.is_none() {
        return Err(ApiError::not_implemented(
            "credential encrypt seam not wired",
        ));
    }
    Ok(())
}

/// GET /api/stores/oauth/shopify/callback (public, state+HMAC).
pub async fn shopify_callback(
    State(s): State<StoresState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    match shopify_callback_inner(&s, &q).await {
        Ok((name, shop)) => html(oauth_success_html(&name, &shop)),
        Err(e) => e.into_response(),
    }
}
async fn shopify_callback_inner(
    s: &StoresState,
    q: &HashMap<String, String>,
) -> Result<(String, String), ApiError> {
    let (client_id, client_secret) = shopify_app()?;
    let secret = state_secret().map_err(|_| unauthorized())?;
    let state = verify_oauth_state(
        q.get("state").map(String::as_str).unwrap_or_default(),
        &secret,
        now_ms(),
    )
    .filter(|st| st.provider == "shopify")
    .ok_or_else(unauthorized)?;
    let code = q.get("code").cloned().unwrap_or_default();
    let shop = normalise_domain(q.get("shop").map(String::as_str)).unwrap_or_default();
    if code.is_empty() || shop.is_empty() || Some(&shop) != state.shop.as_ref() {
        return Err(unauthorized());
    }
    if !verify_shopify_install_hmac(q, &client_secret)
        || !install_timestamp_fresh(q.get("timestamp").map(String::as_str), now_ms())
    {
        return Err(unauthorized());
    }
    // Cipher check BEFORE exchange: code stays unburned on 501.
    require_cipher(s)?;
    let t = state
        .tenant_id
        .parse::<uuid::Uuid>()
        .map_err(|_| unauthorized())?;
    let adapter = ShopifyStore::new();
    let exchanged = adapter
        .exchange_authorization_code(&shop, &client_id, &client_secret, &code)
        .await
        .map_err(|e| {
            if e.0.contains("invalid_grant") {
                ApiError::bad(
                    "The Shopify authorization code is expired or already used. Restart the connect from EcoMate → Sales Channels → Connect a store.",
                )
            } else {
                ApiError(HttpError::new(
                    502,
                    "Shopify refused the connection exchange. Please try connecting again from EcoMate → Sales Channels.",
                ))
            }
        })?;
    let access_token = exchanged
        .get("accessToken")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let identity = adapter
        .fetch_shop_identity(&shop, &access_token)
        .await
        .map_err(|_| {
            ApiError(HttpError::new(
                502,
                "Shopify refused the connection exchange. Please try connecting again from EcoMate → Sales Channels.",
            ))
        })?;
    let domain = identity
        .get("myshopifyDomain")
        .and_then(Value::as_str)
        .and_then(|d| normalise_domain(Some(d)))
        .unwrap_or_else(|| shop.clone());
    let store_name = state
        .name
        .clone()
        .or_else(|| {
            identity
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| domain.clone());
    let mut credentials = json!({
        "shop": domain, "clientId": client_id,
        "clientSecret": client_secret, "oauthAccessToken": access_token,
    });
    if let Some(refresh) = exchanged.get("refreshToken") {
        credentials["oauthRefreshToken"] = refresh.clone();
    }
    if let Some(expires) = exchanged.get("expiresIn").and_then(Value::as_i64) {
        let at = time::OffsetDateTime::now_utc() + time::Duration::seconds(expires);
        if let Ok(text) = at.format(&time::format_description::well_known::Rfc3339) {
            credentials["oauthAccessTokenExpiresAt"] = json!(text);
        }
    }
    let (_id, name) =
        connect_or_reconnect(s, t, "SHOPIFY", &store_name, &domain, &credentials).await?;
    Ok((name, shop))
}

/// POST /api/stores/oauth/woocommerce/callback?state= (public).
/// 200 only on stored keys (Woo revokes on any other status).
pub async fn woo_callback(
    State(s): State<StoresState>,
    Query(q): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, ApiError> {
    let secret = state_secret().map_err(|_| unauthorized())?;
    let state = verify_oauth_state(
        q.get("state").map(String::as_str).unwrap_or_default(),
        &secret,
        now_ms(),
    )
    .filter(|st| st.provider == "woocommerce")
    .ok_or_else(unauthorized)?;
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let consumer_key = body
        .get("consumer_key")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let consumer_secret = body
        .get("consumer_secret")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if consumer_key.is_empty() || consumer_secret.is_empty() {
        return Err(ApiError::bad(
            "WooCommerce did not return a consumer key/secret",
        ));
    }
    require_cipher(&s)?;
    let t = state
        .tenant_id
        .parse::<uuid::Uuid>()
        .map_err(|_| unauthorized())?;
    let store_url = state.store_url.clone().unwrap_or_default();
    let domain = normalise_domain(Some(&store_url)).unwrap_or_else(|| store_url.clone());
    let name = state.name.clone().unwrap_or_else(|| domain.clone());
    let credentials = json!({
        "baseUrl": store_url, "consumerKey": consumer_key,
        "consumerSecret": consumer_secret,
    });
    let (store_id, _name) =
        connect_or_reconnect(&s, t, "WOOCOMMERCE", &name, &domain, &credentials).await?;
    Ok(Json(json!({"ok": true, "storeId": store_id})))
}

/// GET /api/stores/oauth/woocommerce/return?state=&success=
pub async fn woo_return(Query(q): Query<HashMap<String, String>>) -> Response {
    let secret = match state_secret() {
        Ok(v) => v,
        Err(_) => return unauthorized().into_response(),
    };
    let Some(state) = verify_oauth_state(
        q.get("state").map(String::as_str).unwrap_or_default(),
        &secret,
        now_ms(),
    )
    .filter(|st| st.provider == "woocommerce") else {
        return unauthorized().into_response();
    };
    let success = matches!(q.get("success").map(String::as_str), Some("1" | "true"));
    if success {
        let store_url = state.store_url.clone().unwrap_or_default();
        let name = state.name.clone().unwrap_or_else(|| store_url.clone());
        html(oauth_success_html(&name, &store_url))
    } else {
        html(oauth_declined_html())
    }
}
