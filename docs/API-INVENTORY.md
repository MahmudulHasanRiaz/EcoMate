# EcoMate API Inventory

Concise surface map (audit 2026-12-10). Counts are handler/controller
counts at audit time, not a contract — recount before relying on them.

## Served surfaces

| Surface | Protocol | Size / path | State |
|---|---|---|---|
| tenant-api | REST (NestJS/Fastify) | ~1,102 handlers / 150 controllers, `/api/*` | Live |
| saas-api | REST (NestJS/Fastify) | 344 handlers / 61 controllers, `/api/*` | Live |
| auth | Better Auth + internal REST | `/api/better-auth/*` + 16 internal routes (`/internal/*`) | Live |
| go-api (`apps/inbox-intake`) | REST | Inbox/courier webhook intake, ticket verify, health/ready | Dark / canary (no traffic flipped) |
| Unified Inbox realtime | Socket.IO `/inbox` | Node gateway | Live |
| Unified Inbox realtime (Go) | Socket.IO `/api/socket.io/` | go-api realtime gateway | Dark |
| Orders realtime | SSE | tenant-api orders stream | Live |
| Realtime fanout | SSE | `realtime-fanout` service | Dark |
| GraphQL | — | **None served.** Outbound Shopify GraphQL client only | — |
| gRPC | — | **None** (no server, no client) | — |

## Inbound webhooks

| Source | Path family | Served by |
|---|---|---|
| Meta Messenger + Instagram | `/api/webhooks/inbox/meta` (+ GET hub verify) | tenant-api live; go-api dark |
| WhatsApp | `/api/webhooks/inbox/whatsapp` (+ GET hub verify) | tenant-api live; go-api dark |
| TikTok | `/api/webhooks/inbox/tiktok` | tenant-api live; go-api dark |
| Courier: Steadfast, Pathao, RedX, Carrybee | `/api/webhooks/courier/{provider}` | tenant-api live; go-api dark (flag-gated) |
| WooCommerce / Shopify store events | store webhook routes on tenant-api | Live |

Signature verification precedes parsing on inbox/courier intake;
unknown bindings ack-drop without an oracle (see go-api package doc).

## Outbound integrations

| Kind | Targets |
|---|---|
| Tracking / attribution | Ad-platform server-side events (Meta CAPI et al.), GA4 |
| Courier | Steadfast, Pathao, RedX, Carrybee APIs (booking, status, labels) |
| Store sync | WooCommerce REST, Shopify REST + GraphQL (outbound only) |
| Messaging | Meta / WhatsApp / TikTok send APIs, SMS gateways, SMTP |
| Payments / misc | Payment gateways, object storage (R2/S3) |

## Internal-route guards (defense in depth)

| Layer | Rule |
|---|---|
| Caddy edge | `/internal/*` and `/api/internal/*` 404 on public hosts — no public route exists |
| G1–G3 Node guards | tenant-api (`isDirectPlatformServiceRequest`), saas-api and auth (`isDirectInternalPeer`): direct private/loopback/link-local TCP peer **and** no `x-forwarded-for` / `x-forwarded-host` / `x-forwarded-proto` / `forwarded` header. A Caddy-relayed public request fails despite its private peer |
| Service token | `x-platform-service-token` constant-time compare on top of the peer check; empty secret disables the route (fail closed) |
| go-api | `POST /internal/inbox/socket-ticket/verify` now applies the same private-peer + no-forwarded-headers check before the token (F3 fix; was token-only) |

## Published ports

Only Caddy faces the internet. Everything else is reached over the
overlay network by service DNS (`tenant-api:4000`,
`tenant-storefront:3000`, `tenant-admin:80`, `tenant-pos:80`, …).

| Service | Host publish | Reachable from |
|---|---|---|
| caddy | `80:80`, `443:443` | Public (the only public entry) |
| tenant-api | `127.0.0.1:${BACKEND_PORT:-4000}:4000` | Host loopback only (F1 fix) |
| tenant-storefront | `127.0.0.1:${STOREFRONT_PORT:-3000}:3000` | Host loopback only (F1 fix) |
| tenant-admin | `127.0.0.1:${ADMIN_PORT:-8080}:80` | Host loopback only (F1 fix) |
| tenant-pos | `127.0.0.1:${POS_PORT:-8081}:80` | Host loopback only (F1 fix) |
| All other services | — (no `ports:`) | Overlay network only |

F1 rationale: the four app services previously published on `0.0.0.0`,
bypassing Caddy entirely — unauthenticated metrics on tenant-api and
swu-ingest forgery through the storefront proxy were reachable
directly. Nothing external needs the direct ports: Caddy and every
service-to-service caller use overlay service DNS, and healthchecks
are container-local.
