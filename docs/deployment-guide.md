# EcoMate Deployment Guide

> **Purpose.** EcoMate is a multi-tenant SaaS. A fresh from-zero deploy is
> rare, but when it happens — and on every update after it — the exact flow,
> prerequisites, order of steps, and the reason for each step must be known
> and repeatable. Nothing in this guide may be skipped silently. If you add
> a service, env var, secret, workflow, or external dependency, update this
> guide in the same change (see §9).
>
> **Secrets policy.** This guide lists env var and secret **names only**.
> Never write a secret value in this file, in chat, or in the repo.

Last reviewed: 2026-12-07 (immutable per-service image tags +
Portainer API deploy; stale-:latest root fix).

---

## 1. Deploy model at a glance

| Piece | What it is | Why |
|---|---|---|
| Branch `staging` | All work lands here first | Staging earns every change before production sees it |
| Branch `main` | Production | Promote `staging → main` only after staging proof; `main` is never edited directly for SaaS work |
| Images | `ghcr.io/mahmudulhasanriaz/ecomate-saas-<service>:<commit-sha>` (immutable; `latest` also pushed, never deployed) | CI builds once; the server only pulls the pinned SHA |
| Orchestration | Docker Swarm via Portainer, stack **`ecomate-staging`**, endpoint **6** ("KVM 4") | One stack = the whole SaaS (13 services) |
| Stack definition | **Git-managed**: Portainer reads `docker-compose.yml` from this repo, ref `refs/heads/staging` | Compose changes are reviewed in git, not typed into Portainer |
| Edge | Caddy service (only service on host 80/443), on-demand TLS for tenant hosts; 308 redirect aliases to main host | Tenant/custom domains get certs automatically; verified aliases redirect page paths incl. /admin |
| App downloads | Public repo `MahmudulHasanRiaz/EcoMate-Downloads` (CI publish target) → `downloads-sync` mirror → served from our domain `/downloads/*` + landing `/download` | Private-repo assets cannot be linked publicly; people download from our server, never GitHub (§6) |

**Hard rules**

- **Endpoint 3 / stack `ecomate-web` is NOT staging. Never touch it.**
- **Never touch existing single-tenant DNS on `ecomate.bd`.** Only create
  NEW records. The live single-tenant business depends on those records.
- **Auth and SMS/OAuth providers are configured from the console UI, never
  Portainer env.** Env only carries bootstrap secrets (see §3.3).
- **Build Images always runs with `runner=github`.** Never the Mac
  self-hosted runner (it is not guaranteed online, and builds must not
  depend on a personal machine).
- A green build is **not** proof of a runnable image (§5, runtime-presence
  gate), and "pushed/deployed" is not "live" until the running service is
  verified (§5 step 6).

### 1.1 The one-time stack git-ref change

When the working branch was renamed (`feat/saas-multitenant` → `staging`,
2026-12-02), the Portainer stack still pointed at the deleted branch. The
fix is a **one-time manual config change** in Portainer (stack settings →
Git reference → `refs/heads/staging`). After that, every redeploy
automatically pulls the latest `docker-compose.yml` from `staging` — no
manual step per deploy. Repeat this only if the branch is renamed again.

---

## 2. Architecture being deployed

Services in `docker-compose.yml` (13): `postgres`, `redis`, `backend`,
`worker`, `storefront`, `admin`, `pos`, `platform-api`, `auth-service`,
`platform-admin`, `landing`, `caddy`, `media-static`.

- `backend` = tenant API (NestJS); `worker` = same image, queue processors
  only (`WORKER_MODE=worker`). Migrations run in `backend` startup only —
  never run two migrators at once.
- `platform-api` + `platform-admin` = SaaS control plane (console:
  staging `saas.staging.em.commercians.com`, production canonical
  `console.em.commercians.com`). `saas.em.commercians.com` is only a legacy production
  alias: at production DNS/Caddy setup, point it at the edge and let
  Caddy permanently redirect it to `console.em.commercians.com`; never use it
  as the canonical console URL/host in config, links, or OAuth returns.
  The public landing domain `ecomate.bd` must not host the SaaS console.
- `auth-service` = central Better Auth (own database `ecomate_auth`, org
  plugin, 7-day sessions, TOTP, email-OTP). Central redirect hosts:
  staging `auth.staging.em.commercians.com`, production
  `auth.em.commercians.com`. One central OAuth redirect for all tenants —
  per-tenant redirect listing does not scale.
- `landing` = public front door + signup (staging
  `www.staging.ecomate.bd`). `media-static` = nginx serving the uploads
  volume so image bytes never occupy the backend CPU.
- Databases in one Postgres: `ecomate` (tenants, RLS), `ecomate_platform`,
  `ecomate_auth`. Runtime connects as `ecomate_app` (NOSUPERUSER,
  NOBYPASSRLS) — superusers bypass RLS and the boot gate refuses to start.

Compose constraints (proven live; do not "fix" them):

- Swarm validates Compose v3: `depends_on` list form only, no `platform:`,
  no `pull_policy:`, networks `driver: overlay`.
- No nested `${...:-...${...}...}` expressions — Portainer's git-stack
  substitution mangles them.
- Never bind-mount repo files into services (broke the whole stack
  2026-11-03); inline config instead (see `media-static`).
- Swarm ignores `depends_on` ordering: every service must tolerate
  briefly-unavailable dependencies.

---

## 3. Prerequisites — from-zero checklist

Do these **in order**. Each step exists because a later step fails without
it.

### 3.1 Server

- [ ] VPS with Docker Swarm initialised; ports 80/443 free for Caddy
      (a per-client stack binding them will block the SaaS stack).
- [ ] Portainer installed; Swarm endpoint created; stack created as
      **Git-managed** from this repo, file `docker-compose.yml`, ref
      `refs/heads/staging` (§1.1).
- [ ] Persistent volumes will be created by the stack (`postgres-data`,
      `uploads-data`, `backup-data`, `redis-data`,
      `license-data`, `platform-exports-data`, `platform-media-data`,
      `caddy-data`, `caddy-config`). `caddy-data` must persist — losing it
      forces re-issuance of every tenant cert (Let's Encrypt rate limits).
      `license-data` holds the generated encryption key — losing it makes
      license/device/OAuth-token data permanently unreadable.

### 3.2 GitHub

- [ ] Repo `MahmudulHasanRiaz/EcoMate` (private). Only branches `main`
      (production) and `staging` (work).
- [ ] Actions secrets (names only):
  - `SAAS_PORTAINER_WEBHOOK` — legacy Portainer stack redeploy webhook.
    A bare webhook redeploy does NOT roll unchanged `:latest` specs
    (stale-image root cause) — superseded by the API deploy below.
  - `PORTAINER_API_KEY` — Portainer access token used by
    `scripts/portainer-deploy.mjs` to set per-service SHA tags and
    git-redeploy with re-pull. Plus Actions variables
    `PORTAINER_URL`, `PORTAINER_STACK_ID`, `PORTAINER_ENDPOINT_ID`,
    `PORTAINER_STACK_NAME` (names/ids only, no secret values here).
  - `DOWNLOADS_REPO_TOKEN` — fine-grained PAT scoped to **only**
    `EcoMate-Downloads`, Contents read/write, used by the Flutter publish
    job (§6). Nothing else may use it.
- [ ] Actions variable `SAAS_DEPLOY_ENABLED=true` (Deploy SaaS is skipped
      unless set — a guard against deploying the wrong repo/stack).
- [ ] Public repo `MahmudulHasanRiaz/EcoMate-Downloads` exists (§6).
- [ ] Note: the GitHub App/integration **cannot write
      `.github/workflows/*`** (403). Workflow changes go through the GitHub
      web UI. `workflow_dispatch` also requires the workflow file to exist
      on the default branch (`main`) — that is why `build-flutter-apps.yml`
      exists on `main` even though builds run from `staging`.

### 3.3 Stack env vars (Portainer stack environment)

Names only — values live in Portainer, never in git. Grouped by purpose:

- **Domains/hosts:** `CLIENT_DOMAIN`, `SAAS_PRIMARY_DOMAIN`,
  `SAAS_BASE_DOMAINS`, `SAAS_CUSTOM_DOMAIN_CNAME`,
  `SAAS_CUSTOM_DOMAIN_EDGE_IPV4`, `SAAS_CUSTOM_DOMAIN_EDGE_IPV6`
  (bootstrap only — console Domains config is the source of truth),
  `SAAS_APP_DOMAIN`,
  `PLATFORM_LANDING_HOST`, `PLATFORM_ADMIN_HOST`,
  `PLATFORM_ADMIN_LEGACY_HOST`, `PLATFORM_API_HOST`,
  `PLATFORM_LANDING_URL`, `PLATFORM_ADMIN_URL`, `PUBLIC_API_BASE_URL`,
  `AUTH_HOST`, `AUTH_PUBLIC_URL`, `AUTH_TENANT_PRIMARY_DOMAIN`,
  `AUTH_PLATFORM_API_URL`, `AUTH_TRUSTED_PROXIES`, `ACME_EMAIL`,
  `MEDIA_PUBLIC_BASE_URL`, `SEO_INDEXING_ENABLED` (`false` on staging).

`AUTH_TENANT_PRIMARY_DOMAIN` is a **fallback only**: impersonation and
social handoff hosts are built from the platform's live domain config
(`domains.primaryDomain` in the tenant registry), so staging resolves
`<slug>.staging.faah.net` without an env change. Set it to
`staging.faah.net` on staging (production `faah.net`) for the
registry-unavailable case; with neither configured the issue endpoint
answers `503 tenant_primary_domain_unconfigured` instead of minting a
token for an NXDOMAIN host.
- **Database:** `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`,
  `TENANT_APP_DB_PASSWORD` (no default — stack fails closed without it;
  must be URL-safe).
- **Auth/secrets:** `JWT_SECRET`, `JWT_REFRESH_SECRET`,
  `BETTER_AUTH_SECRET`, `PLATFORM_JWT_SECRET`,
  `PLATFORM_JWT_REFRESH_SECRET`, `INTERNAL_SERVICE_SECRET`,
  `INTERNAL_SHARED_SECRET`, `APP_ENCRYPTION_KEY` (64 hex; encrypts stored
  SMTP passwords + TOTP secrets), `REVALIDATION_SECRET`, `TLS_ASK_TOKEN`,
  `TENANT_AUTH_MODE`, `CONSOLE_AUTH_MODE`.
- **Bootstrap/admin:** `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `SEED_DUMMY_DATA`,
  `RUN_PLATFORM_SEED` (first deploy only, then `false`),
  `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD`, `PLATFORM_ADMIN_NAME`.
- **Signup protection:** `TURNSTILE_SECRET_KEY` (Cloudflare Turnstile;
  staging widget "EcoMate SaaS Signup").
- **Image tags / environment marker:** one tag variable PER app
  service — `BACKEND_IMAGE_TAG` (backend + worker),
  `STOREFRONT_IMAGE_TAG`, `ADMIN_IMAGE_TAG`, `POS_IMAGE_TAG`,
  `PLATFORM_API_IMAGE_TAG`, `PLATFORM_ADMIN_IMAGE_TAG`,
  `LANDING_IMAGE_TAG`, `CADDY_IMAGE_TAG`, `AUTH_SERVICE_IMAGE_TAG`.
  Each holds the immutable commit-SHA tag CI pushed for that service;
  deploy/rollback set only the changed services (§5/§7). The
  `latest` default only boots a fresh stack. (The old whole-stack
  `IMAGE_TAG` is retired; the deploy script seeds per-service vars
  from it once if a stack still carries it.) And `DEPLOYMENT_ENV`
  (default `staging`; the **production stack MUST set
  `DEPLOYMENT_ENV=production`** or strict prod env validation —
  required secrets, no localhost/staging hosts — stays off with a
  loud boot warning. Staging also runs `NODE_ENV=production`, hence
  the separate marker).
- **Backup (names only):** `BACKUP_STORAGE_DIR`, `BACKUP_WORK_DIR`,
  `BACKUP_MAX_UPLOAD_BYTES`, `BACKUP_MAX_RESTORE_BYTES`,
  `BACKUP_DUMP_TIMEOUT`, `BACKUP_ARCHIVE_TIMEOUT`,
  `BACKUP_RESTORE_TIMEOUT`, `BACKUP_WRITE_DRAIN_TIMEOUT`,
  `BACKUP_QUEUE_DRAIN_TIMEOUT`, `BACKUP_DOWNLOAD_TTL_MS`,
  `BACKUP_RESTORE_DATABASE_URL`, and the optional off-site copy
  `BACKUP_R2_ENDPOINT` / `BACKUP_R2_ACCESS_KEY` /
  `BACKUP_R2_SECRET_KEY` / `BACKUP_R2_BUCKET`. **Backup auth:**
  backup/restore/download operations are authenticated admin
  operations — never public links; downloads are short-lived
  (`BACKUP_DOWNLOAD_TTL_MS`), the R2 keys and restore DB URL live
  only in stack env (never git/chat/console), and a restore target
  is a separate database URL, never the live tenant DB by default.
- **Monitoring:** `SENTRY_DSN` (empty = error reporting off; set per
  environment, never commit a DSN with credentials beyond the
  public key form), service `healthcheck`s in compose, and the
  §5 step 6–7 Portainer task-timestamp + live-surface checks.
  A green build/deploy is not monitoring proof — verify the running
  tasks and the changed surface every deploy.
- **Feature kill switches (all OFF at launch — do not delete):**
  `THIRD_PARTY_STORES_ENABLED`, `store_sync_enabled`,
  `store_product_sync_enabled`, `store_product_import_enabled`,
  `store_order_sync_enabled`, `store_stock_sync_enabled`,
  `store_order_push_enabled`, `store_reconcile_enabled`,
  `store_stock_audit_enabled`.

**Not env:** OAuth providers (Google/GitHub/Facebook), SMTP, and the SMS
gateway are configured **from the console UI**. A feature that is not
configured yet is still built — it hides at runtime until configured;
never skip building it and never hardcode a provider value in env/compose.
Env `AUTH_<provider>_ID/_SECRET` and `SMS_*` exist only as overrides:
a complete OAuth env pair wins over console credentials (the console
badges "Env override active"; platform-api reads presence only), and
non-empty `SMS_*` fields override the stored gateway (console lists
the overridden fields; empty strings mean "no override"). The
Automas `SMS_ENDPOINT`/console endpoint must be https on a public
host. Saved OAuth changes apply automatically via the auth-service
refresher — no restart.

### 3.4 DNS / Cloudflare / external

- [ ] DNS records for landing, console, API, central auth host, and tenant
      wildcard/base domains point at the VPS. **New records only — never
      modify existing single-tenant `ecomate.bd` records.**
- [ ] Cloudflare: start on Free plan; Pro is a configurable upgrade later.
      faah.net tenants share our zone caching; custom-domain tenants use
      their own Cloudflare. Cache: home/listing 15 min, product pages 1 h.
- [ ] **Tenant custom domains — main host + redirect aliases:** each
      tenant picks ONE verified host as its main host (root/apex, `www`,
      or any subdomain e.g. `shop.example.com`). Root-only, `www`-only
      and subdomain-only are all valid; no tenant is forced to add root
      or `www`, and EcoMate never assumes it owns the tenant's root/`www`.
      Any other host redirects ONLY if the tenant explicitly adds it as
      a redirect alias and it verifies (TXT ownership + routing proof).
      An unadded or unverified host never redirects and never gets a cert.
- [ ] **Custom-domain DNS records:** normal/default setup is a subdomain
      (`www`, `shop`, etc.) with **exactly one CNAME + one TXT** and no
      extra DNS record. EcoMate handles subdomain routing, TLS,
      canonical redirects, and PWA identity after verification.
      Root/apex is only an optional alternative for a tenant who
      explicitly wants the root itself to work: A to the console-published
      edge IPv4, plus AAAA only if an IPv6 edge is published, or
      ALIAS/ANAME/CNAME flattening where the provider supports it.
      Never require root/`www` pairing or extra records for normal setup.
- [ ] **Tenant-admin + storefront PWA:** each tenant host serves a dynamic
      storefront manifest at `/manifest.webmanifest` (scope `/`) and a
      minimal tenant-admin manifest at `/admin/manifest.webmanifest`
      (id/scope/start under `/admin/`, standalone). Purpose is only
      installable app feel/no browser bar/no repeated link visit — no
      offline business work, push, or native/Flutter benefits. Workers
      are network-only for API/auth/private/non-GET traffic, cache only
      hashed static assets/icons, and show a truthful offline fallback
      instead of stale data. Storefront worker excludes `/admin`, `/pos`,
      and `/api`. Redirect aliases install from the canonical main host.
- [ ] **Cloudflare-proxied tenants (orange cloud):** public DNS returns
      Cloudflare IPs, so the origin A/CNAME is invisible and is not
      required to verify. Verification = exact TXT token at
      `_ecomate-verify.<host>` + signed HTTP probe
      (`/.well-known/ecomate-domain-probe`) through the proxy proving the
      request reaches the EcoMate edge. Start Cloudflare SSL/TLS at
      Flexible or Full while the origin cert is issued; once Caddy
      on-demand TLS has issued for the host, switch to Full (Strict).
      Leaving Flexible on is not "done".
- [ ] **Redirect aliases (Caddy):** a verified alias answers page paths
      with `308` to `https://<main><original path>?<query>` — path and
      query preserved, including `/admin` and `/admin/...`. `/api/*` is
      never redirected. One hop only; the main host never redirects.
- [ ] Turnstile widget created; secret in stack env (above).
- [ ] OAuth apps (when enabling): Google clients exist for staging and
      production with **only the central redirect URIs** (§2). GitHub and
      Facebook apps do not exist yet — social row stays hidden until a
      provider is configured in console.
- [ ] **Shopify one-click connect (console-configured, never env):** the
      platform Shopify app's Client ID/secret are entered in SaaS console
      → Settings → OAuth → Shopify card and stored AES-256-GCM-encrypted in
      the DB (`shopify_oauth` platform setting); the tenant backend reads
      them via platform-api's service-token internal endpoint (60 s cache,
      no restart). Env vars are only a pre-console fallback — once a console
      row is saved it is authoritative (disabling in console turns connect
      off even if env is set). Partner app: App URL
      `https://api.<env>.em.commercians.com/store-install`, redirection URL
      `https://api.<env>.em.commercians.com/api/stores/oauth/shopify/callback`,
      11 scopes (incl. merchant-managed fulfilment read/write), embedded
      app OFF, legacy install flow ON, custom distribution. Apps created
      on/after 2026-12-01 must use **expiring offline tokens**: the token
      exchange sends `expiring=1` (body is only client_id + client_secret +
      code + expiring) and stores the refresh token + expiry; the provider
      refreshes near expiry / on 401. Without `expiring=1` the minted token
      is rejected by the Admin API.
- [ ] **WooCommerce one-click connect:** no platform config needed — the
      merchant approves on their store and Woo POSTs consumer keys to
      `/api/stores/oauth/woocommerce/callback`. That callback **must return
      HTTP 200**; Woo treats any other status (incl. 201) as failure and
      revokes the just-generated key.
- [ ] **Caddy OAuth callback routing:** the api-host block must route
      `/api/stores/oauth/shopify/callback`,
      `/api/stores/oauth/woocommerce/callback` and
      `/api/stores/oauth/woocommerce/return` to `backend:4000`
      (`@store_oauth_callbacks` handle). Without it callbacks fall through
      to platform-api and 404. Authenticated authorize endpoints stay on
      the tenant host.
- [ ] **Sales Channels entities:** migration
      `20261203230000_sales_channel_entities_pos` adds `SalesChannelEntity`
      (messaging/phone), `PosShowroomStaff` (multi-role), `PosTerminal`,
      plus `logoUrl` on Store/Warehouse and `hours` on Warehouse. It runs
      with the normal backend migration step — no extra deploy action, but
      the admin Sales Channels pages (Overview/Website/POS/Messaging/Phone)
      need backend + admin images from the same commit.
- [ ] SMS gateway (when enabling phone OTP): platform-shared gateway
      configured from console (MiMSMS, BulkSMSBD, UmmahHostBD, Automas).
      Provider IP/host whitelist must be approved by the provider before
      the API works from staging. BTRC rule: promotional SMS must be
      Bengali (Unicode); OTP may be English.

### 3.5 First-boot ordering (must-do, in order)

1. [ ] Create database **`ecomate_auth`** in Postgres **before**
       `auth-service` first starts — `migrate deploy` does not create it.
2. [ ] `RUN_PLATFORM_SEED=true` for the first deploy only (seeds
       superadmin, feature catalog, free trial plan; idempotent), then set
       back to `false`.
3. [ ] Deploy the stack; backend startup runs tenant migrations and
       provisions the `ecomate_app` role.
4. [ ] Verify all 13 services running and healthy (§5 step 6), then log in
       to the console and configure SMTP / OAuth / SMS from the UI.
5. [ ] Create/verify a canary tenant and prove login end-to-end before
       calling the environment ready.

---

## 4. Workflows

| Workflow | File | Trigger | Purpose |
|---|---|---|---|
| Build Images | `.github/workflows/ci.yml` | Manual dispatch | Guards, unit tests, RLS gates, security scan, per-service image build → GHCR |
| Build service image | `.github/workflows/build-service-image.yml` | Called by Build Images | Shared buildx build/push logic (`latest` + short-sha) |
| Deploy SaaS | `.github/workflows/deploy-saas.yml` | Manual dispatch + confirm checkbox | Must set per-service SHA tags via `scripts/portainer-deploy.mjs` (webhook-only POST is the stale-image bug); builds nothing |
| Build Flutter Apps | `.github/workflows/build-flutter-apps.yml` | Manual dispatch + push path-filter `apps/packing/**` | 4 apps × 5 platforms (§6) |
| Build Mobile | `.github/workflows/build-mobile.yml` | Manual | Legacy Capacitor workflow — Capacitor removed 2026-12-04; delete/replace this workflow via GitHub web UI (connector cannot write workflows). Flutter apps build in `build-flutter-apps.yml` |
| Perf Budgets | `.github/workflows/perf-budgets.yml` | — | Performance budget checks |

Build rules:

- **Always `runner=github`** for Build Images; never the Mac self-hosted
  runner.
- Build only what changed (per-service toggles, path filters, layer/pub/
  Gradle/CocoaPods caches). Do not rebuild the same thing unnecessarily.
- The dispatch dialog can auto-submit when a dropdown changes — set
  branch/inputs first, dropdowns last.

---

## 5. Standard update deploy (the normal flow)

1. **Land the change on `staging`.** Tests first. For `apps/admin`
   changes the type gates are `npm run typecheck` (`tsc -b`) **and**
   `npm run build` — bare `npx tsc --noEmit` in `apps/admin` checks
   nothing (root tsconfig has `"files": []`) and has shipped a
   build-breaking error before.
2. **Dispatch Build Images** on `staging`, `runner=github`, ticking only
   the services that changed. Why manual: nothing deploys by accident on
   push.
3. **Verify the run**: guards, unit tests, RLS gates, and security scan
   green. A transient registry timeout is a retry, not a code change —
   but never ignore a real failure, and never pause after a failed build:
   read the failure and move to a fix.
4. **Runtime-presence gate:** a green build is not proof of a runnable
   image. Confirm the built image actually contains the expected runtime
   files/entrypoint before deploying.
5. **Deploy the pinned SHA tags** for exactly the services Build
   Images built, at that build's commit SHA:
   `node scripts/portainer-deploy.mjs --tag <short-sha> --services <csv>`
   with `PORTAINER_URL`/`PORTAINER_API_KEY`/`PORTAINER_STACK_ID`/
   `PORTAINER_ENDPOINT_ID`/`PORTAINER_STACK_NAME` in the environment.
   It merges the tag vars into the stack env (preserving everything
   else) and git-redeploys with `RepullImageAndRedeploy`. The changed
   spec string forces Swarm to roll those services onto the immutable
   image. ⚠️ A bare Deploy SaaS webhook POST is NOT a deploy of new
   code: unchanged `:latest` specs may keep serving the old image
   (2026-12-02 landing; 2026-12-07 Build #189/Deploy #54 storefront).
   Until the workflow is updated in the GitHub web UI to run this
   script, run the script itself — do not dispatch the webhook alone.
6. **Verify in Portainer** (endpoint 6, stack `ecomate-staging`):
   - 14/14 services running;
   - **task timestamps are new** for every service you changed, and
     each changed service's image shows the deployed SHA tag.
7. **Live-verify**: canary tenant login renders, the changed surface works
   on the real staging host, every variant checked (light/dark,
   role/package gating where relevant). "Deployed" ≠ "live" until this
   passes.
8. **Record it**: tick the checkbox / update the plan doc with commit SHA,
   build number, deploy number. An item is done only with tests + live
   verification + commit + push + tick.

---

## 6. Flutter apps & the download page

- One codebase (`apps/packing`) builds four apps — **EcoMate** (all-in-one),
  **EcoMate Packing**, **EcoMate Order Management**, **EcoMate POS** — for
  **Android, iOS, Windows, macOS, Web** (4×5 = 20 builds, proven green
  2026-12-03). Module access is gated after login/org selection by package
  entitlement **and** user permission; unauthorised users see a no-access
  state, and backend APIs enforce the same permission.
- `build-flutter-apps.yml`: dispatch inputs app×platform; push trigger is
  path-filtered to `apps/packing/**` with a detect job narrowing the
  matrix; analyze+test gate; GitHub-hosted runners only; predictable
  artifact names (`EcoMate.apk`, `EcoMate-Packing.apk`,
  `EcoMate-Order-Management.apk`, `EcoMate-POS.apk`, plus
  `-iOS/-macOS/-Windows/-Web` zips).
- Publish job uploads to the rolling **`app-latest`** release in this
  (private) repo **and** to the public **`EcoMate-Downloads`** repo:
  artifacts to its rolling release, plus a generated **`downloads.json`**
  manifest (app, platform, file, URL, version, size, sha256, commit,
  built_at) committed to its `main`. Partial-platform runs merge with the
  existing manifest so other platforms are not dropped. The upload step
  skips cleanly if `DOWNLOADS_REPO_TOKEN` is absent — builds never fail
  on it. Token scope: that one public repo, Contents read/write only.
- **Downloads are served from OUR server, never GitHub** (Boss rule
  2026-12-03): the stack's `downloads-sync` service (python:3.12-alpine,
  inline script, no secrets — source repo is public) polls the public
  manifest every 5 min (`DOWNLOADS_SYNC_INTERVAL_SECONDS`), downloads
  changed assets into the `downloads-data` volume with sha256
  verification + atomic rename (manifest written last), and
  `media-static` + the Caddy landing-host `/downloads/*` route serve
  them on our domain. Landing **`/download`** reads the mirrored
  manifest internally (`http://media-static:80/downloads/downloads.json`,
  60 s cache/ISR; `DOWNLOADS_MANIFEST_URL` env overrides) and links
  same-origin `/downloads/<file>` — the manifest's GitHub URL is only
  the sync source. A new build appears automatically — no redeploy,
  no manual edit. Stack is now **14 services**.
- iOS builds are unsigned (no public-page install); the page says so.
  Store listings (Play/App Store) come later; links switch over then.

---

## 7. Rollback

- **Feature/auth flags first** (fastest, no redeploy of code):
  `TENANT_AUTH_MODE` flips tenant auth between `legacy-jwt` and
  `central-ba` (global — flips all staging tenants at once; canary =
  verification order, rollback = flip back; rehearsed and proven
  2026-11-28). `CONSOLE_AUTH_MODE` likewise for the console. Flag flips
  take effect via stack env + redeploy of the affected service.
- **Code rollback:** fastest is the per-service tag vars — re-run
  `scripts/portainer-deploy.mjs --set <service>=<previous-sha>` for
  the affected services (the deploy log prints the previous values;
  §3.3). Otherwise redeploy the previous
  known-good commit — point the stack git ref at that commit (or
  revert on `staging`), re-run Build Images for affected services,
  then Deploy SaaS and re-verify §5 steps 6–7 (task timestamps new,
  changed surface live). Database migrations are forward-only: check
  migration compatibility before rolling code back, and never roll
  `DEPLOYMENT_ENV` back to `staging` on the production stack to
  silence prod validation.
- **Kill switches:** third-party store sync features default OFF (§3.3);
  turning one off is an env change + redeploy, no code change.

---

## 8. Production readiness — do not claim it yet

Staging and production share code with only the host swapped, but
production is **not** established. Before claiming production readiness,
all of these must be done and live-proven the same way staging was:

- [ ] Production build path (images built from `main` after
      `staging → main` promotion) and production server/stack setup.
- [ ] Production DNS/TLS proven (note: `www.ecomate.bd` currently does not
      resolve — needs an explicit decision; do not touch existing
      single-tenant DNS to fix it, §1).
- [ ] Production OAuth (central redirect `auth.em.commercians.com`),
      SMS gateway, and Turnstile proven live.
- [ ] Production stack env complete (§3.3), `ecomate_auth` created (§3.5),
      seed run once, canary-equivalent tenant verified.
- [ ] Backup/restore proven on the production volumes.
- [ ] Custom-domain main/alias flow proven on production edge IPs
      (apex A/AAAA, Cloudflare proxied → Full (Strict), alias 308
      incl. `/admin`, subdomain-only tenant untouched).

---

## 9. Keeping this guide current (mandatory)

Every change that touches deployment must update this guide **in the same
change**. Checklist — if you added/changed any of these, edit the matching
section before merging:

- [ ] New/removed service → §2 list + compose constraints if any.
- [ ] New env var → §3.3 (name + group + why; never the value).
- [ ] New secret/variable → §3.2 (name + scope + who uses it).
- [ ] New workflow or trigger change → §4 table.
- [ ] New external dependency (DNS, provider, whitelist, console-configured
      integration) → §3.4, including what must be approved/configured
      before it works.
- [ ] Deploy-order or first-boot requirement → §3.5.
- [ ] New fragility or proven-live lesson → §10 with the date it bit us.
- [ ] Rollback behaviour change → §7.
- [ ] Bump "Last reviewed" at the top.

---

## 10. Known fragilities

- **`:latest` services may not restart** on stack redeploy if their spec
  is unchanged — root-fixed 2026-12-07 with immutable per-service SHA
  tags + `scripts/portainer-deploy.mjs` (§5 step 5). Still check task
  timestamps (§5 step 6); a webhook-only redeploy remains unsafe.
- ~~**Auth-service OAuth loader resolves config once at boot**~~ —
  fixed 2026-12-05: boot resolves with bounded retry/backoff and a
  background refresher rebuilds/swaps the Better Auth instance when
  resolved credentials change. Console OAuth saves apply
  automatically; no auth-service restart.
- **Staging apex `staging.ecomate.bd` (no www) has no TLS/site** — the
  working staging landing is `www.staging.ecomate.bd`. The apex was never
  routed; do not change core routing to chase it without a decision.
- **`www.ecomate.bd` DNS is broken** (does not resolve); the public
  landing serves nothing there right now. Needs an explicit decision —
  existing single-tenant DNS must not be touched (§1).
- **Admin bare `tsc --noEmit` is vacuous** — use `npm run typecheck` +
  `npm run build` (§5 step 1).
- **Workflow files cannot be written by the GitHub integration** — use
  the web UI (§3.2); the Upload-files page can hang, editor paste works.
- **Proxied Cloudflare hides origin DNS records** — custom-domain
  verification must use TXT + HTTP probe (§3.4), and Flexible left on
  after cert issuance is a silent insecure end state. (2026-12-06)
- **Session is shared across admin/storefront/POS** on a tenant domain —
  sign-out signs out everywhere (by design; remember when testing).
