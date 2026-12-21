# Session guard + auth client — coverage (wave 2 lane A)

Node evidence: main `69d487c` — `common/guards/central-session-auth.guard.ts`,
`auth/central-auth.client.ts`, `auth/roles.guard.ts`,
`common/guards/permissions.guard.ts`, `packages/feature-flags/{guard,feature-flags.service,decorator}.ts`,
`packages/shared-types/src/feature-catalogue.ts` (DEPENDENCY_MAP source),
`common/permissions/{permissions-loader,effective-permissions,module-access,registry}.ts`,
`permissions/permission-catalogue.ts`, tenancy decorators
(billing-area/revenue-write/skip-subscription), `common/errors/forbidden.ts`.

## Implemented (`crates/ecomate-api/src/guard/`)
- `client.rs` CentralAuthClient: get-session
  `?disableCookieCache=true`, Cookie+Host+synthesized Origin
  forwarded, correlation id; session cache 45s positive/5s
  negative keyed SHA-256(token), in-flight dedupe, outage never
  cached; organization/list 45s/5s + 5min stale-positive;
  membership via `/internal/membership` 45s both ways + 5min
  stale-positive; 10s timeout; 429/5xx → 503
  AUTH_UPSTREAM_UNAVAILABLE, transport → 503 plain detail.
  Env: AUTH_INTERNAL_URL → AUTH_SERVICE_URL → http://auth:4200,
  INTERNAL_SERVICE_SECRET.
- `resolve.rs` CentralSessionAuthGuard decision flow: session →
  profile (auto-create: host-org staff / other-tenant staff 403 /
  empty-org customer, username counter, race re-read) → status
  active → membership role map (owner→superadmin …) → revoked-
  staff ORG_NOT_MEMBER → customer profile upsert → permissions
  (loader error 401) → impersonation actor. Membership+profile
  read concurrently (tokio::join) as Node.
- `permissions.rs` computeEffectivePermissions branch-for-branch
  (superadmin all-open, preset supremacy, admin stray-override
  judgement call, module marks, malformed-JSON degrade) +
  302-key catalogue extracted from Node (`permission_catalogue.rs`).
- `features.rs` canUse with transitive DEPENDENCY_MAP (100
  features, 54 with deps, extracted `feature_catalogue.rs`),
  `*` except store_migration, cycle fail-closed,
  validateDependencies.
- `metadata.rs` RouteMeta = @Public/@Roles/@Permissions/
  @PermissionsAny/@OwnScoped/@RequiresFeature/@BillingArea/
  @RevenueWrite/@SkipSubscription; default-deny declaration test;
  feature union de-duplicated in declaration order.
- `resolve::authorize` Roles → Feature → Permissions order,
  superadmin role bypass, own-scoped anonymous denial.
- `errors.rs` Node-exact bodies: coded 403 {statusCode,code,
  message[,feature],timestamp,path}, plain 401/503 with error
  label, 500 internal without label.
- `middleware.rs` axum guard fn: public pass-through on outage/
  no-session (user attached when resolved), protected fail
  closed; inserts AuthUser + StaffContext + InboxActor +
  OrderActor extensions.
- `profile_store.rs` ProfileStore trait + Pg impl via
  with_tenant (UserProfile/Employee/user_permission_overrides/
  access_presets/CustomerProfile/UserSettings SQL).

## Verification
- cargo fmt clean; clippy -p ecomate-api --all-targets -D warnings
  exit 0; cargo test -p ecomate-api 15 passed (10 new guard
  golden: feature chain/wildcard/validate, role map, cookie
  extraction, catalogue shape, effective-permissions rules,
  authorize codes, feature gate, error bodies).

## Unknowns / remaining (honest)
1. Membership BA fallback: Node falls back to BA
   get-full-organization when internal secret absent or
   /internal/membership 404s; Rust fails closed with
   getMemberRoleInternal's message instead. Port fallback or
   confirm internal endpoint always present before staging tick.
2. Bulk memberships (/internal/memberships), linked-account,
   internal user CRUD client methods not ported (guard path only).
3. SQL table/column spellings (UserProfile/UserSettings/
   user_permission_overrides/access_presets) from Prisma naming,
   unverified vs live DDL; CustomerProfile upsert conflict target
   (tenant_id, betterAuthUserId) assumed from Node compound where.
4. Profile-create id generation: Node Prisma cuid vs Rust UUID —
   id format visible in responses; pin at golden pass.
5. No live proof: HTTP client + SQL unexecuted against staging
   auth/DB; cache behaviour unit-level only.
6. Subscription/limit guards consume RouteMeta billing fields
   from tenancy lane; not re-implemented here. Platform-api guard
   twin (operator roles) out of scope.
7. percent-decode malformed cookie: Node throws URIError, Rust
   passes through (token then fails verification upstream).
