//! Session guard + authorization chain (wave 2 lane A).
//!
//! Node parity (main `69d487c`): CentralSessionAuthGuard over the
//! central-auth HTTP client (45 s session cache, membership
//! re-checked per staff request, fail-closed outage), profile
//! auto-create, org-role mapping, preset-supremacy permissions,
//! then Roles → Feature → Permissions guards, default-deny.
//! Route declarations are `RouteMeta` (decorator equivalents).

mod client;
mod errors;
mod feature_catalogue;
mod features;
mod metadata;
pub(crate) mod mfa;
mod middleware;
mod permission_catalogue;
mod permissions;
mod profile_store;
mod resolve;
mod route_meta_table;
mod session;
mod subscription;
#[cfg(test)]
mod tests;

pub use client::{CentralAuthClient, CentralAuthConfig};
pub use errors::GuardError;
pub use features::{
    active_features, can_use, dependencies_of, is_catalogue_feature, validate_dependencies,
};
pub use metadata::{RouteMeta, RouteMetaEntry, lookup_route_meta};
pub use middleware::{GuardState, guard};
pub use permissions::{
    EMPLOYEE_DEFAULT_PERMISSIONS, EffectivePermissionsInput, all_permissions,
    compute_effective_permissions, is_known_permission, module_permission_keys,
    role_default_permissions, sanitize_permissions,
};
pub use profile_store::{PgProfileStore, ProfileStore, UserProfileRow};
pub use resolve::{AuthUser, ResolveInput, authorize, resolve_user};
pub use route_meta_table::ROUTE_META_TABLE;
pub use session::{
    CentralOrganization, CentralSession, UserRole, map_org_role, map_user_role,
    session_token_from_cookie,
};
pub use subscription::{SubscriptionState, subscription_guard};
