//! HTTP handlers: OAuth social + handoffs + change-email +
//! central pages (/auth/social/start|app-return, /auth/two-factor).
//! Route table lives in `http::router`.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;

use crate::errors::AuthResult;
use crate::handoff::{self, RedirectOutcome};
use crate::http::{callback_check, client_ip, cookie_header, rate_check, user_agent, with_cookies};
use crate::oauth::{self, SignInSocialBody};
use crate::oauth_provider::SOCIAL_PROVIDERS;
use crate::service::{self, AuthState};

fn host_header(headers: &HeaderMap) -> String {
    headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

fn redirect_response(outcome: RedirectOutcome) -> Response {
    let mut res = (StatusCode::FOUND, "").into_response();
    if let Ok(v) = outcome.location.parse() {
        res.headers_mut().insert("location", v);
    }
    for c in outcome.cookies {
        if let Ok(v) = c.parse() {
            res.headers_mut().append("set-cookie", v);
        }
    }
    res
}

/// POST /sign-in/social.
pub async fn sign_in_social(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<SignInSocialBody>,
) -> AuthResult<Response> {
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    callback_check(
        &state,
        body.error_callback_url.as_deref(),
        "errorCallbackURL",
    )
    .await?;
    callback_check(
        &state,
        body.new_user_callback_url.as_deref(),
        "newUserCallbackURL",
    )
    .await?;
    let ip = rate_check(&state, &headers, "/sign-in/social")?;
    let outcome = oauth::sign_in_social(
        &state,
        &host_header(&headers),
        &body,
        &ip,
        user_agent(&headers).as_deref(),
        &cookie_header(&headers),
    )
    .await?;
    let mut res = with_cookies(outcome.body, outcome.cookies);
    if let Some(location) = outcome.location
        && let Ok(v) = location.parse()
    {
        res.headers_mut().insert("location", v);
    }
    Ok(res)
}

/// Callback query (BA schema subset).
#[derive(Deserialize)]
pub struct CallbackQuery {
    code: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    state: Option<String>,
}

/// GET /callback/{provider}.
pub async fn callback(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Path(provider): Path<String>,
    Query(q): Query<CallbackQuery>,
) -> AuthResult<Response> {
    let ip = client_ip(&headers);
    let outcome = oauth::callback(
        &state,
        &host_header(&headers),
        &provider,
        q.code.as_deref(),
        q.error.as_deref(),
        q.error_description.as_deref(),
        q.state.as_deref(),
        &ip,
        user_agent(&headers).as_deref(),
        &cookie_header(&headers),
    )
    .await?;
    Ok(redirect_response(RedirectOutcome {
        location: outcome.location,
        cookies: outcome.cookies,
    }))
}

/// rt/code query for handoff GET endpoints.
#[derive(Deserialize)]
pub struct HandoffQuery {
    rt: Option<String>,
    code: Option<String>,
    error: Option<String>,
    token: Option<String>,
    provider: Option<String>,
}

/// GET /social/landing.
pub async fn social_landing(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<HandoffQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/social/landing")?;
    let outcome =
        handoff::social_landing(&state, q.rt.as_deref(), &cookie_header(&headers)).await?;
    Ok(redirect_response(outcome))
}

/// GET /social/error.
pub async fn social_error(
    State(state): State<AuthState>,
    Query(q): Query<HandoffQuery>,
) -> AuthResult<Response> {
    let outcome = handoff::social_error(&state, q.rt.as_deref(), q.error.as_deref()).await?;
    Ok(redirect_response(outcome))
}

/// GET /social/consume.
pub async fn social_consume(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<HandoffQuery>,
) -> AuthResult<Response> {
    rate_check(&state, &headers, "/social/consume")?;
    let ip = client_ip(&headers);
    let outcome = handoff::social_consume(
        &state,
        &host_header(&headers),
        q.code.as_deref(),
        q.rt.as_deref(),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(redirect_response(outcome))
}

/// app-exchange body.
#[derive(Deserialize)]
pub struct AppExchangeBody {
    code: Option<String>,
}

/// POST /social/app-exchange.
pub async fn social_app_exchange(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<AppExchangeBody>,
) -> AuthResult<Response> {
    let ip = rate_check(&state, &headers, "/social/app-exchange")?;
    let (body, cookies) = handoff::social_app_exchange(
        &state,
        body.code.as_deref(),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(with_cookies(body, cookies))
}

/// GET /impersonation/consume.
pub async fn impersonation_consume(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<HandoffQuery>,
) -> AuthResult<Response> {
    let ip = client_ip(&headers);
    let outcome = handoff::impersonation_consume(
        &state,
        &host_header(&headers),
        q.token.as_deref(),
        &ip,
        user_agent(&headers).as_deref(),
    )
    .await?;
    Ok(redirect_response(outcome))
}

/// change-email body.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEmailBody {
    new_email: String,
    #[serde(rename = "callbackURL")]
    callback_url: Option<String>,
}

/// POST /change-email (sensitive session; disabled in EcoMate).
pub async fn change_email(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(body): Json<ChangeEmailBody>,
) -> AuthResult<Response> {
    callback_check(&state, body.callback_url.as_deref(), "callbackURL").await?;
    let (_session, user) = service::require_session(&state, &cookie_header(&headers)).await?;
    let cookies =
        oauth::change_email(&state, &user, &body.new_email, body.callback_url.as_deref()).await?;
    Ok(with_cookies(json!({ "status": true }), cookies))
}

fn js_string(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('<', "\\u003c")
}

fn html_page(body: String) -> Response {
    let mut res = (StatusCode::OK, body).into_response();
    if let Ok(v) = "text/html; charset=utf-8".parse() {
        res.headers_mut().insert("content-type", v);
    }
    res
}

/// GET /auth/social/start?provider=&rt= — central start page.
/// Functional port of social-pages.ts (same-origin fetch then
/// navigate); full bilingual styling parity is a named gap.
pub async fn social_start_page(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Query(q): Query<HandoffQuery>,
) -> Response {
    let provider = q.provider.clone().unwrap_or_default();
    let valid = handoff::validate_return_to(&state, q.rt.as_deref()).await;
    let (Some(valid), true) = (valid, SOCIAL_PROVIDERS.contains(&provider.as_str())) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request" })),
        )
            .into_response();
    };
    let host = host_header(&headers);
    let callback = format!(
        "https://{host}/api/better-auth/social/landing?rt={}",
        crate::oauth_provider::form_encode(&valid.return_to)
    );
    let error_callback = format!(
        "https://{host}/api/better-auth/social/error?rt={}",
        crate::oauth_provider::form_encode(&valid.return_to)
    );
    let label = match provider.as_str() {
        "github" => "GitHub",
        "facebook" => "Facebook",
        _ => "Google",
    };
    let cancel = if valid.app_return {
        "ecomate://auth/social?error=cancelled".to_string()
    } else {
        valid.return_to.clone()
    };
    html_page(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <title>Redirecting to {label} — EcoMate</title></head><body>\
         <main><h1>EcoMate</h1><p>Redirecting to {label}…</p>\
         <p id=\"error\" role=\"alert\"></p>\
         <a href={cancel_js}>Cancel — back to sign in</a></main>\
         <script>(async()=>{{try{{\
         const res=await fetch('/api/better-auth/sign-in/social',{{method:'POST',\
         headers:{{'content-type':'application/json'}},\
         body:JSON.stringify({{provider:{provider_js},callbackURL:{callback_js},\
         errorCallbackURL:{error_js}}})}});\
         const data=await res.json().catch(()=>null);\
         if(data&&data.url){{window.location.href=data.url;return;}}\
         document.getElementById('error').textContent='Sign-in failed. Please try again.';\
         }}catch(e){{document.getElementById('error').textContent=\
         'Sign-in is temporarily unavailable. Please try again in a moment.';}}}})();</script>\
         </body></html>",
        cancel_js = js_string(&cancel),
        provider_js = js_string(&provider),
        callback_js = js_string(&callback),
        error_js = js_string(&error_callback),
    ))
}

/// GET /auth/social/app-return — cancel bounce to the app scheme.
pub async fn social_app_return() -> Response {
    redirect_response(RedirectOutcome {
        location: "ecomate://auth/social?error=cancelled".to_string(),
        cookies: vec![],
    })
}

/// GET /auth/two-factor?rt= — central 2FA page (functional port;
/// verifies via /two-factor/verify-totp then resumes landing).
pub async fn two_factor_page(
    State(state): State<AuthState>,
    Query(q): Query<HandoffQuery>,
) -> Response {
    let Some(valid) = handoff::validate_return_to(&state, q.rt.as_deref()).await else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request" })),
        )
            .into_response();
    };
    let landing = format!(
        "/api/better-auth/social/landing?rt={}",
        crate::oauth_provider::form_encode(&valid.return_to)
    );
    html_page(format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <title>Two-factor authentication — EcoMate</title></head><body>\
         <main><h1>EcoMate</h1><p>Enter the 6-digit code from your authenticator app.</p>\
         <p id=\"error\" role=\"alert\"></p>\
         <input id=\"code\" inputmode=\"numeric\" autocomplete=\"one-time-code\">\
         <button id=\"verify\" type=\"button\">Verify and continue</button></main>\
         <script>document.getElementById('verify').addEventListener('click',async()=>{{\
         try{{const res=await fetch('/api/better-auth/two-factor/verify-totp',\
         {{method:'POST',headers:{{'content-type':'application/json'}},\
         body:JSON.stringify({{code:document.getElementById('code').value}})}});\
         if(res.ok){{window.location.href={landing_js};return;}}\
         document.getElementById('error').textContent='Invalid code. Please check and try again.';\
         }}catch(e){{document.getElementById('error').textContent=\
         'Verification is temporarily unavailable. Please try again in a moment.';}}}});</script>\
         </body></html>",
        landing_js = js_string(&landing),
    ))
}
