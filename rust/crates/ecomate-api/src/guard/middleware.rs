//! Axum middleware wiring the guard chain onto a route.
//!
//! Order inside one route layer (Node global guard order after
//! tenancy/subscription/limit): CentralSessionAuthGuard →
//! RolesGuard → FeatureGuard → PermissionsGuard. On success the
//! resolved user is inserted as extensions: `AuthUser` plus the
//! per-module actor seams (`StaffContext`, `InboxActor`,
//! `OrderActor`) existing handlers already read. Public routes
//! pass through anonymous on outage/no-session, with the user
//! attached when a session does resolve (Node behaviour).

use std::collections::HashSet;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use uuid::Uuid;

use super::client::CentralAuthClient;
use super::errors::GuardError;
use super::metadata::RouteMeta;
use super::profile_store::{ActivityRecord, ProfileStore};
use super::resolve::{AuthUser, ResolveInput, authorize, resolve_user};
use super::session::session_token_from_cookie;
use crate::catalog::StaffContext;
use crate::inbox::InboxActor;
use crate::orders::OrderActor;
use crate::tenant_middleware::TenantContext;

/// Shared guard state (one per process).
#[derive(Clone)]
pub struct GuardState {
    /// Central auth client.
    pub client: CentralAuthClient,
    /// Tenant profile store.
    pub store: Arc<dyn ProfileStore>,
}

/// The guard middleware function. Attach per route:
/// `axum::middleware::from_fn_with_state((state, meta), guard)`.
pub async fn guard(
    State((state, meta)): State<(GuardState, RouteMeta)>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    let method = request.method().as_str().to_string();
    let ip = header(&request, "x-forwarded-for")
        .and_then(|v| v.split(',').next().map(|s| s.trim().to_string()))
        .filter(|v| !v.is_empty());
    let user_agent = header(&request, "user-agent");
    match run(&state, &meta, &mut request).await {
        Ok(actor) => {
            let response = next.run(request).await;
            // Tenant activity write path (cycle-16): record staff
            // mutations so Activity Logs shows today's actions.
            // Best-effort spawn: never delays or fails the request.
            if let Some((tenant_id, user)) = actor
                && matches!(method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
                && path.starts_with("/api/")
                && !path.starts_with("/api/activity-logs")
            {
                let store = state.store.clone();
                let record = ActivityRecord {
                    actor_user_id: user.user_id.clone(),
                    actor_name: format!("{} {}", user.first_name, user.last_name)
                        .trim()
                        .to_string(),
                    actor_email: user.email.clone(),
                    actor_role: user.role.as_str().to_string(),
                    method,
                    path,
                    status_code: i64::from(response.status().as_u16()),
                    ip_address: ip,
                    user_agent,
                };
                tokio::spawn(async move {
                    if let Err(e) = store.record_activity(tenant_id, record).await {
                        tracing::warn!(error = ?e, "activity log write failed");
                    }
                });
            }
            response
        }
        Err(e) => e.into_response_with_path(&path),
    }
}

async fn run(
    state: &GuardState,
    meta: &RouteMeta,
    request: &mut Request,
) -> Result<Option<(Uuid, AuthUser)>, GuardError> {
    let tenant = request.extensions().get::<TenantContext>().cloned();
    let cookie = header(request, "cookie");
    let host = tenant
        .as_ref()
        .and_then(|t| t.canonical_host.clone())
        .or_else(|| header(request, "host"));
    let correlation_id =
        header(request, "x-correlation-id").or_else(|| header(request, "x-request-id"));
    let tenant_id = tenant
        .as_ref()
        .and_then(|t| Uuid::parse_str(&t.tenant_id).ok())
        .unwrap_or(Uuid::nil());

    let user = match resolve_user(
        &state.client,
        state.store.as_ref(),
        &ResolveInput {
            tenant_id,
            cookie: cookie.as_deref(),
            host: host.as_deref(),
            correlation_id: correlation_id.as_deref(),
        },
    )
    .await
    {
        Ok(user) => user,
        Err(e) => {
            // Outage: public routes pass without a user; protected
            // routes fail closed with the upstream error.
            if meta.public {
                // A session cookie was presented but did not
                // resolve: the caller is silently downgraded to
                // anonymous/public semantics (e.g. staff product
                // picker seeing only the public catalogue). Warn
                // with route + error kind only — never the cookie.
                if session_token_from_cookie(cookie.as_deref()).is_some() {
                    tracing::warn!(
                        method = %request.method(),
                        route = %request.uri().path(),
                        error_status = e.status,
                        error_code = e.code.unwrap_or("plain"),
                        "guard.public_route_session_unresolved"
                    );
                }
                None
            } else {
                return Err(e);
            }
        }
    };

    if user.is_none() && !meta.public {
        tracing::warn!(
            tenant_id = %tenant_id,
            cookie_present = cookie.is_some(),
            session_token_present = cookie
                .as_deref()
                .is_some_and(|c| c.contains("better-auth.session_token=")),
            "guard.authentication_required"
        );
        return Err(GuardError::authentication_required());
    }

    // MFA required-not-enrolled gate (after grace): only
    // me/enrolment/policy surfaces pass; public routes and
    // impersonated sessions are exempt.
    if !meta.public
        && let Some(user) = user.as_ref()
        && tenant_id != Uuid::nil()
        && !super::mfa::gate_allows(
            request.method().as_str(),
            request.uri().path(),
        )
        // Only unenrolled owner/admin can ever be gated
        // (staff/customer required is clamped; force is
        // owner/admin only) — everyone else skips the load.
        && super::mfa::prompt_eligible(user.role)
        && !user.impersonated
        && !user.session.user.two_factor_enabled.unwrap_or(false)
    {
        let policy_text = state.store.mfa_policy_text(tenant_id).await?;
        let tenant_policy = policy_text
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .map(|v| ecomate_core::mfa_policy::TenantMfaPolicy::from_json(&v))
            .unwrap_or_default();
        let platform = super::mfa::platform_mfa_policy().await;
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        if super::mfa::user_gate_blocks(&platform, &tenant_policy, user, now) {
            return Err(GuardError::mfa_setup_required());
        }
    }

    let held_features: HashSet<String> = tenant
        .as_ref()
        .and_then(|t| t.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    authorize(meta, user.as_ref(), &held_features)?;

    let actor = match user {
        Some(user) => {
            insert_actors(request, &user);
            request.extensions_mut().insert(user.clone());
            // Staff only: customer/guest traffic is not admin activity.
            (user.is_staff() && tenant_id != Uuid::nil()).then_some((tenant_id, user))
        }
        None => None,
    };
    Ok(actor)
}

fn header(request: &Request, name: &str) -> Option<String> {
    request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// Fill the per-module actor extension seams from the resolved user.
fn insert_actors(request: &mut Request, user: &AuthUser) {
    request
        .extensions_mut()
        .insert(StaffContext(user.is_staff()));
    request.extensions_mut().insert(InboxActor {
        user_id: Some(user.user_id.clone()),
        permissions: user.permissions.clone(),
    });
    request.extensions_mut().insert(OrderActor {
        user_id: Some(user.user_id.clone()),
        email: Some(user.email.clone()),
        role: Some(user.role.as_str().to_string()),
        first_name: Some(user.first_name.clone()),
        last_name: Some(user.last_name.clone()),
        phone: user.phone.clone(),
    });
}
