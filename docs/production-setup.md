# EcoMate Production Setup — same VPS, separate stack, main branch

Boss decisions 2026-12-11:
- Production on the **same VPS** as staging, **separate Portainer stack**
  (`ecomate-prod`, endpoint 6 KVM 4), same Portainer.
- Production deploy **from `main` only** (workflow enforces branch per target).
- Domains: **ecomate.bd = landing only**; whole SaaS on
  **em.commercians.com** (console/auth/api); tenants on **faah.net**
  (`{slug}.faah.net` + custom domains).
- Pricing is **not** a deployment blocker (plans priced later from the
  pricing conversation; pilot tenants can run internal/free meanwhile).

## Domain map (production stack env)
| Role | Host | Env |
|---|---|---|
| Landing | www.ecomate.bd (apex ecomate.bd 308→www) | PLATFORM_LANDING_HOST=www.ecomate.bd, SAAS_PRIMARY_DOMAIN=ecomate.bd |
| Console | console.em.commercians.com | PLATFORM_ADMIN_HOST |
| Legacy alias | saas.em.commercians.com → console | PLATFORM_ADMIN_LEGACY_HOST |
| Platform API + webhooks | api.em.commercians.com | PLATFORM_API_HOST |
| Central auth | auth.em.commercians.com | AUTH_HOST, AUTH_PUBLIC_URL=https://auth.em.commercians.com |
| Tenant base | {slug}.faah.net | SAAS_BASE_DOMAINS=faah.net, TENANT_PRIMARY_DOMAIN=faah.net |
| App domain | em.commercians.com | SAAS_APP_DOMAIN=em.commercians.com |
| Custom-domain CNAME target | cname.faah.net | SAAS_CUSTOM_DOMAIN_CNAME |

Compose/Caddy defaults now match this map (api default changed
api.ecomate.bd → api.em.commercians.com). Staging keeps its explicit
staging hosts in its stack env — defaults never reach staging.

DNS: create NEW records only (console/auth/api.em.commercians.com,
*.faah.net + faah.net, cname.faah.net) pointing at the VPS
(189.31.38.170). Do not touch existing ecomate.bd single-tenant records
until the landing cutover is explicitly decided.

## Same-VPS port plan (only one edge can own 80/443)
Loopback service ports are env-parameterised; production stack must use
distinct values: BACKEND_PORT=14000, STOREFRONT_PORT=13000,
ADMIN_PORT=18080, POS_PORT=18081 (staging: 4000/3000/8080/8081).

EDGE DECISION REQUIRED before creating the prod stack: staging Caddy
currently owns 80/443. Two stacks cannot both bind them. Options:
1. **Production Caddy becomes the sole edge** (recommended): prod stack
   Caddy binds 80/443 and serves prod hosts; staging hosts move behind
   it too (staging Caddy scaled to 0, staging services reached via a
   shared external overlay network with aliases), or staging moves to
   non-standard ports behind Cloudflare.
2. Staging Caddy stays edge and proxies prod hosts to the prod stack —
   production then depends on the staging stack. Not recommended.
Caddy ports are env-parameterised (CADDY_HTTP_PORT/CADDY_HTTPS_PORT) so
either stack can be the non-edge one during transition.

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
