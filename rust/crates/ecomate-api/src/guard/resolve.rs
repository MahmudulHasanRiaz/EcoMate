//! Authenticated-user resolution + authorization decisions — Node
//! `CentralSessionAuthGuard.canActivate` + RolesGuard +
//! PermissionsGuard + FeatureGuard (main `69d487c`), in Node guard
//! order: session → profile → status → membership/role →
//! permissions → roles → feature → permissions.
//!
//! (Subscription/limit guards run before the session guard in Node
//! and read `RouteMeta` billing fields; they live in tenancy.)

use std::collections::HashSet;
use std::sync::Arc;

use uuid::Uuid;

use super::client::CentralAuthClient;
use super::errors::GuardError;
use super::features::can_use;
use super::metadata::RouteMeta;
use super::profile_store::{ProfileStore, UserProfileRow};
use super::session::{CentralSession, UserRole, map_org_role};

/// Resolved `request.user` equivalent.
#[derive(Debug, Clone)]
pub struct AuthUser {
    /// Tenant profile id.
    pub user_id: String,
    /// Central (Better Auth) user id.
    pub central_user_id: String,
    /// Backend role from org membership (customer when none).
    pub role: UserRole,
    /// CustomerProfile id for customers; None for staff.
    pub customer_profile_id: Option<String>,
    /// Effective permission keys.
    pub permissions: Vec<String>,
    /// First name (profile).
    pub first_name: String,
    /// Last name (profile).
    pub last_name: String,
    /// Email (profile).
    pub email: String,
    /// Phone (profile).
    pub phone: Option<String>,
    /// Session is an impersonation session.
    pub impersonated: bool,
    /// Operator central user id when impersonated.
    pub impersonation_actor: Option<String>,
    /// Verified central session.
    pub session: Arc<CentralSession>,
}

impl AuthUser {
    /// Staff = org member role (not customer).
    pub fn is_staff(&self) -> bool {
        self.role.is_staff()
    }
}

/// Inputs the middleware gathers before resolution.
pub struct ResolveInput<'a> {
    /// Tenant id (org id for membership).
    pub tenant_id: Uuid,
    /// Raw Cookie header.
    pub cookie: Option<&'a str>,
    /// Tenant host to forward (canonical host else request host).
    pub host: Option<&'a str>,
    /// Correlation id to propagate upstream.
    pub correlation_id: Option<&'a str>,
}

/// Resolve the session into an `AuthUser`, or `Ok(None)` when there
/// is no session. Outage errors propagate (caller decides public
/// pass-through, exactly as Node).
pub async fn resolve_user(
    client: &CentralAuthClient,
    store: &dyn ProfileStore,
    input: &ResolveInput<'_>,
) -> Result<Option<AuthUser>, GuardError> {
    let Some(session) = client
        .get_session(input.cookie, input.host, input.correlation_id)
        .await?
    else {
        return Ok(None);
    };
    let central_user_id = session.user.id.clone();
    let tenant_id = input.tenant_id;
    let org_id = tenant_id.to_string();

    // Membership and profile are independent reads in Node; the
    // membership result is only consumed for staff profiles.
    let member_fut = client.get_organization_member(
        input.cookie,
        input.host,
        &org_id,
        &central_user_id,
        input.correlation_id,
    );
    let profile_fut = store.find_profile(tenant_id, &central_user_id);
    let (member_result, profile_result) = tokio::join!(member_fut, profile_fut);
    let mut profile = profile_result?;
    if profile.is_none() {
        profile = Some(auto_create_profile(client, store, &session, tenant_id, input).await?);
    }
    let profile = profile.ok_or_else(GuardError::profile_create_failed)?;
    if profile.status != "active" {
        return Err(GuardError::account_not_active());
    }

    let org_role = member_result?;
    let mut role = UserRole::Customer;
    let mut customer_profile_id = None;
    if let Some(org_role) = org_role {
        role = map_org_role(&org_role).ok_or_else(GuardError::unknown_org_role)?;
    } else {
        // Staff markers without membership = revoked staff, fail
        // closed instead of silently landing as a customer.
        let staff_marker = store.has_employee_row(tenant_id, &central_user_id).await?;
        let module_marks = super::permissions::as_key_array(profile.module_access.as_ref());
        if staff_marker || !module_marks.is_empty() {
            return Err(GuardError::org_not_member());
        }
        let email = if session.user.email.is_empty() {
            profile.email.clone()
        } else {
            session.user.email.clone()
        };
        customer_profile_id = Some(
            store
                .ensure_customer_profile(tenant_id, &profile, &central_user_id, &email)
                .await?,
        );
    }

    let permissions = store
        .load_permissions(
            tenant_id,
            role.as_str(),
            &central_user_id,
            profile.module_access.as_ref(),
        )
        .await
        // Preserve 500 DB failures; only genuine loader denials
        // stay 401. Never destroy session on DB error.
        .inspect_err(|e| {
            tracing::error!(status = e.status, error = %e.message, "guard permissions load failed");
        })?;

    let impersonation_actor = session.session.impersonated_by.clone();
    Ok(Some(AuthUser {
        user_id: profile.id,
        central_user_id,
        role,
        customer_profile_id,
        permissions,
        first_name: profile.first_name,
        last_name: profile.last_name,
        email: profile.email,
        phone: profile.phone,
        impersonated: impersonation_actor.is_some(),
        impersonation_actor,
        session,
    }))
}

/// Node `autoCreateProfile`: host org in the user's org list →
/// staff; list non-empty without host org → 403; empty → customer.
async fn auto_create_profile(
    client: &CentralAuthClient,
    store: &dyn ProfileStore,
    session: &CentralSession,
    tenant_id: Uuid,
    input: &ResolveInput<'_>,
) -> Result<UserProfileRow, GuardError> {
    let orgs = client
        .list_organizations(input.cookie, input.host, input.correlation_id)
        .await?;
    let org_id = tenant_id.to_string();
    let mut is_staff = false;
    if orgs.iter().any(|o| o.id == org_id) {
        let org_role = client
            .get_organization_member(
                input.cookie,
                input.host,
                &org_id,
                &session.user.id,
                input.correlation_id,
            )
            .await?;
        if org_role.as_deref().and_then(map_org_role).is_none() {
            return Err(GuardError::unknown_org_role());
        }
        is_staff = true;
    } else if !orgs.is_empty() {
        return Err(GuardError::org_not_member());
    }

    let name_source = if !session.user.name.is_empty() {
        session.user.name.clone()
    } else if !session.user.email.is_empty() {
        session.user.email.clone()
    } else {
        "User".to_string()
    };
    let mut parts = name_source.split(' ');
    let first_name = parts.next().filter(|s| !s.is_empty()).unwrap_or("User");
    let last_name = parts.next().filter(|s| !s.is_empty()).unwrap_or("User");
    let base_username = session
        .user
        .email
        .split('@')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("user")
        .to_string();
    let mut username = base_username.clone();
    let mut counter = 1;
    while store.username_exists(tenant_id, &username).await? {
        username = format!("{base_username}{counter}");
        counter += 1;
    }
    match store
        .create_profile(
            tenant_id,
            &session.user.id,
            first_name,
            last_name,
            &username,
            &session.user.email,
            session.user.email_verified,
            is_staff,
        )
        .await
    {
        Ok(profile) => Ok(profile),
        Err(_) => {
            // Race: a concurrent request created it first.
            store
                .find_profile(tenant_id, &session.user.id)
                .await?
                .ok_or_else(GuardError::profile_create_failed)
        }
    }
}

/// Roles + feature + permissions decisions for one route, Node
/// guard order. `user` is None only on public routes (already
/// short-circuited by the caller when public).
pub fn authorize(
    meta: &RouteMeta,
    user: Option<&AuthUser>,
    held_features: &HashSet<String>,
) -> Result<(), GuardError> {
    if meta.public {
        return Ok(());
    }
    if !meta.has_declaration() {
        return Err(GuardError::authorization_missing());
    }
    // RolesGuard.
    if meta.roles.is_empty() {
        if meta.own_scoped && user.is_none() {
            return Err(GuardError::authorization_missing_user());
        }
    } else {
        let role = user.map(|u| u.role.as_str());
        if role != Some("superadmin") && !meta.roles.iter().any(|r| Some(*r) == role) {
            return Err(GuardError::role_denied());
        }
    }
    // FeatureGuard (union of class+handler declarations).
    for required in meta.required_features() {
        if !can_use(held_features, required) {
            return Err(GuardError::feature_not_included(required));
        }
    }
    // PermissionsGuard.
    if meta.permissions.is_empty() && meta.permissions_any.is_empty() {
        if meta.own_scoped && user.is_none() {
            return Err(GuardError::authorization_missing_user());
        }
        return Ok(());
    }
    let held: &[String] = user.map(|u| u.permissions.as_slice()).unwrap_or(&[]);
    if !meta.permissions.iter().all(|p| held.iter().any(|h| h == p)) {
        return Err(GuardError::permission_denied());
    }
    if !meta.permissions_any.is_empty()
        && !meta
            .permissions_any
            .iter()
            .any(|p| held.iter().any(|h| h == p))
    {
        return Err(GuardError::permission_denied());
    }
    Ok(())
}
