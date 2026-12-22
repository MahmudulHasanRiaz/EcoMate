//! Route metadata — the Rust equivalent of Node guard decorators
//! (main `69d487c`): `@Public`, `@Roles`, `@Permissions`,
//! `@PermissionsAny`, `@OwnScoped`, `@RequiresFeature`,
//! `@BillingArea`, `@RevenueWrite`, `@SkipSubscription`,
//! `@SkipTenant`, `@RequiresLimit`.
//!
//! The per-route table is generated from the Node controllers by
//! `tools/gen_route_meta.py` into `route_meta_table.rs` (handler
//! overrides class; features union both levels — Node guard merge
//! semantics). Fields are `&'static` slices so the table is a plain
//! static with zero allocation on the hot path.

/// Authorization + subscription metadata for one route.
#[derive(Debug, Clone, Copy, Default)]
pub struct RouteMeta {
    /// `@Public()` — anonymous allowed; session still resolved when
    /// present (public handlers read `request.user` when signed in).
    pub public: bool,
    /// `@Roles(...)` — any one role passes; superadmin always passes.
    pub roles: &'static [&'static str],
    /// `@Permissions(...)` — ALL keys required.
    pub permissions: &'static [&'static str],
    /// `@PermissionsAny(...)` — ANY one key required.
    pub permissions_any: &'static [&'static str],
    /// `@OwnScoped()` — any authenticated user; handler scopes rows.
    pub own_scoped: bool,
    /// `@RequiresFeature(f, ...deps)` union across class+handler,
    /// each entry `(feature, declared dependencies)`.
    pub features: &'static [(&'static str, &'static [&'static str])],
    /// `@BillingArea(...)` strict-blocking areas (subscription guard).
    pub billing_areas: &'static [&'static str],
    /// `@RevenueWrite()` — never blocked for usage/overage/unpaid.
    pub revenue_write: bool,
    /// `@SkipSubscription()` — subscription gate opt-out (payment-
    /// pending whole-tenant gate still runs BEFORE this in Node).
    pub skip_subscription: bool,
    /// `@SkipTenant()` — route runs without a tenant context
    /// (webhooks, install landing, internal platform calls).
    pub skip_tenant: bool,
    /// `@RequiresLimit(key, amount?)` — plan-limit gate on writes.
    pub requires_limit: Option<(&'static str, i64)>,
}

impl RouteMeta {
    /// Public route (storefront reads, webhooks with own auth).
    pub const fn public() -> Self {
        Self {
            public: true,
            ..Self::empty()
        }
    }
    /// Own-scoped route (any authenticated user).
    pub const fn own_scoped() -> Self {
        Self {
            own_scoped: true,
            ..Self::empty()
        }
    }
    /// Route gated to the given roles.
    pub const fn roles(roles: &'static [&'static str]) -> Self {
        Self {
            roles,
            ..Self::empty()
        }
    }
    /// Route gated to ALL given permission keys.
    pub const fn permissions(keys: &'static [&'static str]) -> Self {
        Self {
            permissions: keys,
            ..Self::empty()
        }
    }
    /// Route gated to ANY of the given permission keys.
    pub const fn permissions_any(keys: &'static [&'static str]) -> Self {
        Self {
            permissions_any: keys,
            ..Self::empty()
        }
    }
    const fn empty() -> Self {
        Self {
            public: false,
            roles: &[],
            permissions: &[],
            permissions_any: &[],
            own_scoped: false,
            features: &[],
            billing_areas: &[],
            revenue_write: false,
            skip_subscription: false,
            skip_tenant: false,
            requires_limit: None,
        }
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
        for (feature, deps) in self.features {
            for key in std::iter::once(feature).chain(deps.iter()) {
                if !out.contains(key) {
                    out.push(key);
                }
            }
        }
        out
    }
}

/// One generated table row: HTTP method + Nest path pattern
/// (`:param` segments) + merged decorator metadata.
#[derive(Debug, Clone, Copy)]
pub struct RouteMetaEntry {
    /// HTTP method (`GET`, `POST`, ...; `ALL` matches any).
    pub method: &'static str,
    /// Path pattern with `:param` segments, `/api` prefix included.
    pub path: &'static str,
    /// Merged decorator metadata for the route.
    pub meta: RouteMeta,
}

/// Look up decorator metadata for a concrete request. Static segments
/// beat `:param` segments (Nest/Express registration order for the
/// known overlaps, e.g. `/api/products/slug/:slug` vs `/:id`), so the
/// best-scoring match wins; ties keep table order. `None` = route not
/// in the Node table (caller must fail closed, never public).
pub fn lookup_route_meta(method: &str, path: &str) -> Option<&'static RouteMetaEntry> {
    let path = path.split('?').next().unwrap_or(path);
    let mut best: Option<(&'static RouteMetaEntry, usize)> = None;
    for entry in super::route_meta_table::ROUTE_META_TABLE {
        if entry.method != "ALL" && !entry.method.eq_ignore_ascii_case(method) {
            continue;
        }
        if let Some(score) = match_score(entry.path, path)
            && best.is_none_or(|(_, s)| score > s)
        {
            best = Some((entry, score));
        }
    }
    best.map(|(entry, _)| entry)
}

/// Segment match; score = number of static segments (higher = more
/// specific). `:param` matches one non-empty segment; a trailing
/// `*`/`*splat` segment matches the rest (Node wildcard routes).
fn match_score(pattern: &str, path: &str) -> Option<usize> {
    let pat: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let got: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let mut score = 0;
    for (i, seg) in pat.iter().enumerate() {
        if seg.starts_with('*') {
            return Some(score);
        }
        let actual = got.get(i)?;
        if seg.starts_with(':') {
            if actual.is_empty() {
                return None;
            }
        } else if seg == actual {
            score += 1;
        } else {
            return None;
        }
    }
    if got.len() == pat.len() {
        Some(score)
    } else {
        None
    }
}
