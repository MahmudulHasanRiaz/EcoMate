//! Route metadata — the Rust equivalent of Node guard decorators
//! (main `69d487c`): `@Public`, `@Roles`, `@Permissions`,
//! `@PermissionsAny`, `@OwnScoped`, `@RequiresFeature`,
//! `@BillingArea`, `@RevenueWrite`, `@SkipSubscription`.
//!
//! One `RouteMeta` is attached per route (see `guard::layer`);
//! handler-level and class-level declarations merge exactly as the
//! Node guards read them: roles/permissions/public are
//! handler-overrides-class, features are the UNION of both levels.

/// Authorization + subscription metadata for one route.
#[derive(Debug, Clone, Default)]
pub struct RouteMeta {
    /// `@Public()` — anonymous allowed; session still resolved when
    /// present (public handlers read `request.user` when signed in).
    pub public: bool,
    /// `@Roles(...)` — any one role passes; superadmin always passes.
    pub roles: Vec<&'static str>,
    /// `@Permissions(...)` — ALL keys required.
    pub permissions: Vec<&'static str>,
    /// `@PermissionsAny(...)` — ANY one key required.
    pub permissions_any: Vec<&'static str>,
    /// `@OwnScoped()` — any authenticated user; handler scopes rows.
    pub own_scoped: bool,
    /// `@RequiresFeature(f, ...deps)` union across class+handler,
    /// each entry `(feature, declared dependencies)`.
    pub features: Vec<(&'static str, Vec<&'static str>)>,
    /// `@BillingArea(...)` strict-blocking areas (subscription guard).
    pub billing_areas: Vec<&'static str>,
    /// `@RevenueWrite()` — never blocked for usage/overage/unpaid.
    pub revenue_write: bool,
    /// `@SkipSubscription()` — subscription gate opt-out (payment-
    /// pending whole-tenant gate still runs BEFORE this in Node).
    pub skip_subscription: bool,
}

impl RouteMeta {
    /// Public route (storefront reads, webhooks with own auth).
    pub fn public() -> Self {
        Self {
            public: true,
            ..Self::default()
        }
    }
    /// Route gated to the given roles.
    pub fn roles(roles: &[&'static str]) -> Self {
        Self {
            roles: roles.to_vec(),
            ..Self::default()
        }
    }
    /// Route gated to ALL given permission keys.
    pub fn permissions(keys: &[&'static str]) -> Self {
        Self {
            permissions: keys.to_vec(),
            ..Self::default()
        }
    }
    /// Route gated to ANY of the given permission keys.
    pub fn permissions_any(keys: &[&'static str]) -> Self {
        Self {
            permissions_any: keys.to_vec(),
            ..Self::default()
        }
    }
    /// Own-scoped route (any authenticated user).
    pub fn own_scoped() -> Self {
        Self {
            own_scoped: true,
            ..Self::default()
        }
    }
    /// Add a `@RequiresFeature` declaration (union semantics).
    pub fn requires_feature(mut self, feature: &'static str, deps: &[&'static str]) -> Self {
        self.features.push((feature, deps.to_vec()));
        self
    }
    /// Add `@BillingArea(...)` areas.
    pub fn billing_areas(mut self, areas: &[&'static str]) -> Self {
        self.billing_areas.extend_from_slice(areas);
        self
    }
    /// Mark `@RevenueWrite()`.
    pub fn revenue_write(mut self) -> Self {
        self.revenue_write = true;
        self
    }
    /// Mark `@SkipSubscription()`.
    pub fn skip_subscription(mut self) -> Self {
        self.skip_subscription = true;
        self
    }

    /// Node default-deny declaration test (Roles/Permissions guards):
    /// a non-public route with none of these is unreachable by design.
    pub fn has_declaration(&self) -> bool {
        !self.roles.is_empty()
            || !self.permissions.is_empty()
            || !self.permissions_any.is_empty()
            || self.own_scoped
    }

    /// Required feature keys: union of feature + declared deps across
    /// all declarations, de-duplicated, declaration order (Node
    /// FeatureGuard `[...new Set(flatMap(...))]`).
    pub fn required_features(&self) -> Vec<&'static str> {
        let mut out: Vec<&'static str> = Vec::new();
        for (feature, deps) in &self.features {
            for key in std::iter::once(feature).chain(deps.iter()) {
                if !out.contains(key) {
                    out.push(key);
                }
            }
        }
        out
    }
}
