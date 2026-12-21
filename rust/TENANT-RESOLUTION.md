# Tenant resolution + entitlements read-path — Rust design (Batch 1 lane C)

Date 2026-12-22. Evidence: EcoMate main `69d487c` files cited inline.
No push; code in `batch1-tenant/rust` copy.

## 1. How Node actually does it (living spec)

Tenant resolution is **not** a per-request DB query. Platform (saas-api)
publishes a registry snapshot; tenant-api keeps it in memory.

- Platform: `GET /internal/tenants/registry` (`x-platform-service-token`),
  `apps/platform-api/src/internal/internal.controller.ts:237`.
- Tenant sync: `TenantRegistrySyncService` polls every
  `TENANT_REGISTRY_REFRESH_MS` (default 60_000) from
  `${PLATFORM_API_URL}/internal/tenants/registry`, header
  `x-platform-service-token: INTERNAL_SERVICE_SECRET`; disabled if either
  env missing; last-known-good kept on failure; entitlement fingerprint
  change publishes WS `registry_changed` tenant topic.
  (`apps/backend/src/tenancy/tenant-registry-sync.service.ts`)
- In-memory maps by slug/host/id (`tenant-registry.service.ts`); domain
  config synced in same payload (`domains`), env fallback until first sync.
- Middleware (`tenant.middleware.ts`, applied `forRoutes('*')` first):
  host = `Host` header; `x-tenant-host` override ONLY when internal request
  (timing-safe `x-internal-secret` = `INTERNAL_SHARED_SECRET` AND private/
  loopback/link-local TCP peer — never x-forwarded-for). No host → next()
  with no context. Alias/redirect host → `X-Robots-Tag: noindex`.
  `DEFAULT_TENANT_ID` bridge only when `NODE_ENV !== 'production'`.
  Unknown host → next() no context (route-level 404 / TenantGuard 403).
- Host classification (`tenant-host.ts:resolveTenantHost`): normalise
  (trim, lower, strip scheme/path/port) → platform hosts exact match
  (landing/platformAdmin/platformApi/webhooks; legacy
  `saas.em.commercians.com` alias) → base-domain suffix: single-label slug,
  reserved slugs (www api saas console admin app status docs mail webhooks
  cname support blog) = unknown; dotted slug tries more-specific base;
  matched base but invalid slug = unknown (never custom); base apex =
  landing; customDomainCname = platformApi; else custom (registry host
  lookup). Canonical = `{slug}.{primaryDomain}`, alias if base ≠ primary.
  Env config: `SAAS_PRIMARY_DOMAIN` (default ecomate.bd),
  `SAAS_BASE_DOMAINS`, `SAAS_FALLBACK_DOMAIN`,
  `SAAS_ALLOW_EXTERNAL_FALLBACK`, `SAAS_CUSTOM_DOMAIN_CNAME`,
  `SAAS_PRIMARY_UNHEALTHY`.

## 2. Exact SQL shapes (platform DB, registry build)

From `apps/platform-api/src/internal/internal.drizzle.ts:listRegistryTenants`
(constant query count, batched by tenant ids):

```sql
SELECT t.id, t.slug, t."isSystem", t.name, t.status,
  (t."trialEndsAt" AT TIME ZONE 'UTC') AS "trialEndsAt",
  (t."graceEndsAt" AT TIME ZONE 'UTC') AS "graceEndsAt",
  s.id AS "sub_id", s.status AS "sub_status",
  (s."trialEndsAt" AT TIME ZONE 'UTC') AS "sub_trialEndsAt",
  (s."currentPeriodStart" AT TIME ZONE 'UTC') AS "sub_currentPeriodStart",
  (s."currentPeriodEnd" AT TIME ZONE 'UTC') AS "sub_currentPeriodEnd",
  pv.id AS "pv_id", pv.price::text AS "pv_price", pv.currency AS "pv_currency",
  pv.features AS "pv_features", pv.limits AS "pv_limits",
  pv.pricing AS "pv_pricing", pl.name AS "pv_planName",
  bo.mode AS "bo_mode", bo."blockedAreas" AS "bo_blockedAreas"
FROM "Tenant" t
LEFT JOIN "Subscription" s ON s."tenantId" = t.id
LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId"
LEFT JOIN "Plan" pl ON pl.id = pv."planId"
LEFT JOIN "TenantBlockingOverride" bo ON bo."tenantId" = t.id
WHERE t.status <> 'DELETED'
ORDER BY t."createdAt" ASC, t.id ASC;

SELECT "tenantId", host, type, status, "isPrimary", role
FROM "TenantDomain" WHERE "tenantId" IN (...) ORDER BY id ASC;
-- hosts published only when status IN ('VERIFIED','ACTIVE');
-- mainHost = isPrimary row; redirectHosts = role='REDIRECT' + verified/active

SELECT s."tenantId", sa.quantity, a.slug, a.features, a.limits
FROM "SubscriptionAddOn" sa
JOIN "Subscription" s ON s.id = sa."subscriptionId"
JOIN "AddOn" a ON a.id = sa."addOnId"
WHERE s."tenantId" IN (...) AND sa."startedAt" <= $now
  AND (sa."endedAt" IS NULL OR sa."endedAt" > $now) ORDER BY sa.id ASC;

SELECT "tenantId", key, value FROM "TenantLimitOverride"
WHERE "tenantId" IN (...) ORDER BY key ASC, id ASC;
-- + pricing overrides / purchases batches (same IN pattern; see file)
```

Registry record (tenant side): id, slug, name, status, hosts, mainHost,
redirectHosts, isSystem, features, limits, planName, subscriptionStatus,
trialEndsAt, currentPeriodEnd, graceEndsAt, validUntil, blockedAreas,
quotaState{included,periodStart,periodEnd,posGraceOrders,postpaid},
effectivePricing, trustedPostpaid. Platform computes blockedAreas,
features (plan ∪ add-ons ∪ unlocks; payment-pending → `[]`; system tenant
gets synthetic inbox features), limits, quota, pricing — backend enforces,
never computes billing.

Rust port decision: keep this architecture 1:1 during coexistence (Rust
tenant-api polls Rust/Node saas-api registry identically). Direct-DB
registry build moves to Rust saas-api in Batch 5 with same SQL. Optional
later optimisation (measured, not assumed): Redis pub/sub invalidation to
cut 60s staleness; poll stays as safety net.

## 3. Cache design (PLAN §5 applied)

- Primary cache = in-process snapshot (Arc swap), no Redis on hot path:
  host resolution is two hashmap lookups, zero IO. This already beats a
  Redis-per-request design; do not add Redis here.
- Refresh: 60s poll (env `TENANT_REGISTRY_REFRESH_MS`), last-known-good on
  failure, fingerprint diff → publish `registry_changed` (WS topic +
  Redis pub/sub channel `ecomate:registry:changed` for multi-replica).
- Quota count cache: per-tenant 30s TTL in-process (Node
  `QUOTA_CACHE_TTL_MS=30_000`), cleared on registry refresh. Rust: same,
  plus single-flight per tenant to avoid stampede on expiry.
- Negative/unknown host: no caching needed (map miss is cheap); rate-limit
  unknown-host floods at edge/guard, not cache.
- Redis keys (only where cross-replica): `ecomate:registry:changed`
  pub/sub; session/entitlement data NOT in Redis (snapshot is truth copy).

## 4. Guard order (app.module.ts APP_GUARD registration order)

Middleware first: TenantMiddleware → NoStore → CorrelationId → IpBlock.
Then guards in order:
1. `TenantGuard` — @SkipTenant bypass; else context required →
   403 `{statusCode:403, code:'TENANT_CONTEXT_REQUIRED', message:'Tenant context is required'}`
2. `TenantSubscriptionGuard` — payment-pending gate FIRST (before
   @SkipSubscription), then skip, reads never blocked, revenue-write
   rules, blocked areas, access state, quota (see §5).
3. `TenantLimitGuard` — @RequiresLimit on writes only.
4. `CentralSessionAuthGuard` — Better Auth session over HTTP.
5. `RolesGuard`, 6. `FeatureGuard` (@ecomate/feature-flags,
   code `FEATURE_NOT_INCLUDED`), 7. `PermissionsGuard`.
Boot: authorization-coverage fail-closed (non-public handler needs
Roles/Permissions/OwnScoped) — Rust equivalent: route table lint in CI.

Error shape everywhere: `{statusCode:403, code, message}` — clients branch
on code. Codes: TENANT_CONTEXT_REQUIRED, TENANT_ACCESS_DENIED,
PAYMENT_PENDING, FEATURE_NOT_INCLUDED, ROLE_DENIED, PERMISSION_DENIED,
ORG_NOT_MEMBER, IP_BLOCKED, AUTHORIZATION_MISSING.

## 5. Gate decisions (pure logic, ported in ecomate-domain::tenancy)

Access state (`tenant-entitlements.service.ts:getAccessState`):
no record → full if system/dev-wildcard else read_only; system → full;
tenant status not in {ACTIVE,TRIAL,PAST_DUE,PAYMENT_PENDING} → suspended;
subscription SUSPENDED/CANCELED/CANCELLED → suspended;
PAYMENT_PENDING (either) → payment_pending; READ_ONLY/EXPIRED → read_only;
PAST_DUE → grace if now ≤ graceEndsAt??validUntil else read_only; else full.

Payment-pending (Boss 2026-12-14, whole-tenant): open prefixes only
/auth /health /billing /subscription /entitlements /internal /metrics
/tenants/resolve /settings /auth-settings /block-settings /customization
/media /images /files /users/me /profile (+ GET /cache-purge/version);
else 403 PAYMENT_PENDING, public vs private message variants.

Subscription guard (writes only; GET/HEAD/OPTIONS never blocked):
@RevenueWrite never blocked except terminally closed (CANCELLED/DELETED);
POS carve-out: revenue+area pos → quota exhausted & graceRemaining≤0 → 403.
Blocked areas (platform-computed; orders/storefront_checkout never
blockable, filtered defence-in-depth) → 403 with area label message.
full/grace + quota exhausted → 403 quota message. read_only/suspended → 403.

Features: dependency map ancestors must pass (cycle = fail closed);
system tenant inbox set {admin_unified_inbox, storefront, inbox_facebook,
inbox_instagram, inbox_whatsapp, inbox_tiktok, inbox_website_chat};
`*` grants all except `store_migration`; alias inbox_messenger →
inbox_facebook; missing features → fail closed prod, dev wildcard.

## 6. Rust implementation (this lane)

- `ecomate-domain::tenancy`: normalise_host/domain, resolve_tenant_host,
  TenantRecord, access_state, subscription_gate (pure, fixture-tested),
  can_use_feature (dependency map injected), is_private_ip.
- `ecomate-api::tenant_middleware`: Registry snapshot (Arc<RwLock<…>> swap),
  axum middleware resolving Host/x-tenant-host (internal check), inserting
  TenantContext extension, X-Robots-Tag on alias/redirect, and
  `gate_response` mapping decision → 403 JSON contract shape.
- Not yet: registry poller task, quota DB count, session guard, route
  metadata table (BillingArea/RevenueWrite/Skip* per route from inventory).

## 7. Unknowns

- FeatureGuard exact message/dependency-map source (@ecomate/feature-flags
  + @ecomate/shared-types DEPENDENCY_MAP) — extract in Batch 1 follow-up.
- validUntil source field in registry payload mapping (sync service map).
- Quota count SQL (feature-flags-drizzle.repository countQuotaOrders).
- Whether Rust saas-api registry endpoint keeps HTTP poll or adds pub/sub
  push — measure staleness pain first; default keep poll.
