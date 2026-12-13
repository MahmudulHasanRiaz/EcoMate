# EcoMate Production Setup — same VPS, separate stack, main branch

Boss decisions 2026-12-11:
- Production on the **same VPS** as staging, **separate Portainer stack**
  (`ecomate-prod`, endpoint 6 KVM 4), same Portainer.
- Production deploy **from `main` only** (workflow enforces branch per target).
- Domains: **ecomate.bd = landing only**; whole SaaS on
  **em.commercians.com** (console/auth/api); tenants on **faah.net**
  (`{slug}.faah.net` + custom domains).
- Boss 2026-12-12: tenant base domains are **both** `faah.net` and
  `ecomate.bd` (tenant may use either subdomain); custom-domain CNAME
  target is **cname.em.commercians.com** (never .bd — a .bd DNS outage
  must not affect login/tenant/custom domains, only the landing);
  API host **api.em.commercians.com**; `SEO_INDEXING_ENABLED=false`
  until landing content is ready; no legacy console host, no tenant
  ADMIN_* seed, SMTP via console UI (not env).
- Pricing is **not** a deployment blocker (plans priced later from the
  pricing conversation; pilot tenants can run internal/free meanwhile).

## Domain map (production stack env)
| Role | Host | Env |
|---|---|---|
| Landing | www.ecomate.bd (apex ecomate.bd 308→www) | PLATFORM_LANDING_HOST=www.ecomate.bd, PLATFORM_LANDING_APEX_HOST=ecomate.bd, SAAS_PRIMARY_DOMAIN=faah.net (first in SAAS_BASE_DOMAINS=faah.net,ecomate.bd; apex vhost is PLATFORM_LANDING_APEX_HOST, not SAAS_PRIMARY_DOMAIN) |
| Console | console.em.commercians.com | PLATFORM_ADMIN_HOST |
| Legacy alias | saas.em.commercians.com → console | PLATFORM_ADMIN_LEGACY_HOST |
| Platform API + webhooks | api.em.commercians.com | PLATFORM_API_HOST |
| Central auth | auth.em.commercians.com | AUTH_HOST, AUTH_PUBLIC_URL=https://auth.em.commercians.com |
| Tenant base | {slug}.faah.net or {slug}.ecomate.bd | SAAS_BASE_DOMAINS=faah.net,ecomate.bd, AUTH_TENANT_PRIMARY_DOMAIN=faah.net, CLIENT_DOMAIN=faah.net |
| App domain | em.commercians.com | SAAS_APP_DOMAIN=em.commercians.com |
| Custom-domain CNAME target | cname.em.commercians.com | SAAS_CUSTOM_DOMAIN_CNAME=cname.em.commercians.com |

Compose/Caddy defaults now match this map (api default changed
api.ecomate.bd → api.em.commercians.com). Staging keeps its explicit
staging hosts in its stack env — defaults never reach staging.

DNS: create NEW records only (console/auth/api/cname.em.commercians.com,
*.faah.net + faah.net, tenant wildcard on ecomate.bd if used) pointing
at the VPS (189.31.38.170). Do not touch existing ecomate.bd
single-tenant records until the landing cutover is explicitly decided.
Note: blank PLATFORM_ADMIN_LEGACY_HOST still expands to the compose
default saas.em.commercians.com redirect block — harmless without DNS.

## Same-VPS port plan (only one edge can own 80/443)
Loopback service ports are env-parameterised; production stack must use
distinct values: BACKEND_PORT=14000, STOREFRONT_PORT=13000,
ADMIN_PORT=18080, POS_PORT=18081 (staging: 4000/3000/8080/8081).

EDGE — IMPLEMENTED (Boss approved option 1, 2026-12-12): production
Caddy is the sole owner of host 80/443 and also serves the staging
hosts. Mechanism: shared external overlay network `ecomate-edge`;
every Caddy-upstream app service joins it with alias
`${DEPLOYMENT_ENV}-<service>` (`staging-*` / `production-*`);
Postgres/Redis do not join. The Caddyfile carries env-gated staging
blocks (EDGE_STAGING_* hosts, *.localhost defaults so the staging
stack's own Caddy never duplicates its env hosts or asks ACME);
only the production stack sets the real staging hosts. Staging
tenant certs are on-demand per host; production saas-api delegates
the TLS ask for `*.staging.faah.net` + `*.staging.ecomate.bd` to
staging-saas-api over the
overlay (EDGE_STAGING_TLS_ASK_TOKEN = staging TLS_ASK_TOKEN, set by
Boss in the prod stack env; fail closed, never suffix-allow — LE
quota). Staging tenant forward_auth uses the same token.

Production stack env additions (non-secret):
EDGE_STAGING_LANDING_HOST=www.staging.ecomate.bd,
EDGE_STAGING_APEX_HOST=staging.ecomate.bd,
EDGE_STAGING_ADMIN_HOST=saas.staging.em.commercians.com,
EDGE_STAGING_API_HOST=api.staging.em.commercians.com,
EDGE_STAGING_AUTH_HOST=auth.staging.em.commercians.com,
EDGE_STAGING_TENANT_HOST=*.staging.faah.net,
EDGE_STAGING_TENANT_HOST_2=*.staging.ecomate.bd,
BACKEND_PORT=14000, STOREFRONT_PORT=13000, ADMIN_PORT=18080,
POS_PORT=18081. Plus EDGE_STAGING_TLS_ASK_TOKEN (Boss, secret).

Transition sequence (short staging public downtime window — do it
in one sitting, night preferred):
1. Create overlay once: Portainer -> Networks -> Add network
   `ecomate-edge`, driver overlay, attachable (or docker CLI
   `docker network create --driver overlay --attachable ecomate-edge`).
   BOTH stacks fail to deploy with the new compose until it exists.
2. Push edge code staging -> build caddy + platform-api images ->
   merge to main -> build main images (7-char tag).
3. Staging stack env: CADDY_HTTP_PORT=127.0.0.1:28080,
   CADDY_HTTPS_PORT=127.0.0.1:28443; redeploy staging stack
   (git pull). Staging public hosts go down here; staging Caddy
   stays alive on loopback as rollback. Verify staging services
   joined ecomate-edge (aliases staging-*).
4. Immediately deploy ecomate-prod stack (main, 80/443, env above).
   Production Caddy binds 80/443 and serves prod + staging hosts.
5. Verify: prod console/auth/api/landing, staging console/api/auth/
   landing, staging tenant admin/storefront, webhook hosts. Check
   Portainer task timestamps (deploy green != live).
6. After proof: staging stack env CADDY_REPLICAS=0, redeploy staging.
   Rollback: prod Caddy replicas 0 / remove prod stack, staging
   CADDY ports back to 80/443 + replicas 1, redeploy staging.
Known widening: app services of both stacks can reach each other on
ecomate-edge (internal endpoints stay token-guarded; /metrics is
edge-blocked publicly but reachable cross-stack — accepted, revisit
if staging gets untrusted tenants).

Volumes/networks are stack-prefixed by Swarm, so DB/uploads/redis do not
collide. Resource limits per service already exist; watch total RAM on
KVM 4 with two stacks — staging is low-traffic, production gets priority.

## Stack creation checklist (Portainer, Boss/Mac Chrome)
1. Merge staging → main, Build Images from main (all=true, runner=github),
   record 7-char short SHA.
2. Portainer → endpoint 6 → Add stack `ecomate-prod`, git repository,
   ref `refs/heads/main`, compose `docker-compose.yml`.
3. Stack env: DEPLOYMENT_ENV=production, domain map above, distinct
   loopback ports, fresh secrets (never copy staging): DB passwords,
   INTERNAL_SERVICE_SECRET, OAUTH_STATE_SECRET,
   TENANT_BACKUP_ENCRYPTION_KEY, session/JWT, Turnstile prod, SMTP prod.
   Boss enters secret values himself.
4. Set GitHub repo vars PROD_STACK_ID / PROD_ENDPOINT_ID (=6) /
   PROD_STACK_NAME (=ecomate-prod). Deploy workflow target=production
   fails closed until these exist.
5. Deploy via workflow: branch main FIRST, target=production,
   image_tag=<short SHA>, services list, confirm. Verify Portainer task
   timestamps + each surface (deploy green ≠ live).
6. Console config: Meta app prod callback/webhook URLs
   (api.em.commercians.com), Google OAuth prod redirect
   (auth.em.commercians.com), SMS gateway, tracking pixels.
7. Create Panjabi Club + Zammam as real tenants (no dummy), WhatsApp
   connect own numbers in production, chat test own numbers.
8. Before public GA: backup restore drill, monitoring/alert test,
   rollback rehearsal (previous short tag), external port probe,
   pricing final + plan grants.

## Do-not
- Full-SHA image tag, ever. Staging branch to production, ever.
- Touch endpoint 3 / ecomate-web stack or existing ecomate.bd DNS
  (except the landing cutover decision).
- Disconnect WhatsApp from Business Suite; touch client Meta portfolios.
- Copy staging secrets/DB into production.
