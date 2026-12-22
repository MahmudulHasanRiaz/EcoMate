# Settings/storefront/landing/media coverage (wave 3 lane C)

Node evidence: main 69d487c controllers/services read directly
(system-settings 2356-line controller, settings, smtp-settings,
auth-settings, block-settings DTO, landing-pages, cms-pages,
feed, media, upload, images, file-validation, media-folders).

## Routes: 82 registered, 0 parity-ticked
- Settings family 56: system-settings 17, settings 6,
  smtp-settings 4, auth-settings 2, block-settings 2,
  landing-pages 9, cms-pages 8, feed 8.
- Media family 26: media 22 (incl. /api/files), upload 3,
  images/resize 1.
- Validate-then-501: landing create/update (title/slug gates),
  smtp test x2 (recipient gate), auth provider upsert
  (mask=unchanged decision), block-settings update (DTO
  minimums/mode/lengths), images/resize (full param rules),
  upload/from-url (url+folder), media folders POST/PATCH
  (normalizeFolder). All other legs honest 501.
- No SQL/storage legs; no live-DB proof. Parity tick requires
  golden diff + isolation, per PLAN.

## Pure logic ported (golden-tested)
- Secret redaction: Node SECRET_SETTING_KEY_RE pattern,
  `<key>_set` presence, smtp_pass historical mask, write-path
  keep-on-empty/mask; feature-family strip (smtp_*/storage_*/
  price_label); brand colour hex gate; brand display modes;
  login-methods normalization (phone gated on SMS, all-off
  fallback); social provider union fixed order; auth secret
  mask (bullet x8) never persisted/returned; SMTP public view
  hasPassword-only, BYO completeness, sanitizeSmtpErrorMessage
  (credential/URL/Authorization redaction + hints + 300 cap),
  parsePort.
- Landing slug ^[a-z0-9-]+$, title gates, Node messages.
- Block DTO minimums, WP mode allowlist, length caps.
- Magic bytes verbatim table (jpeg/png/gif/webp/avif/heic/
  heif/bmp/tiff/mp4/webm/avi/quicktime/mkv/mp3/ogg/wav/m4a),
  SVG stored-XSS gate, unknown media fail-closed; upload
  15MB/20-bulk/mime-family order; folder normalize (depth 5,
  segment 64, reserved first segments), category resolution;
  resize params (JS parseInt prefix, quality 1-100, fit
  allowlist, version 200), If-None-Match */exact/weak.

## Remaining / unknowns
- All SQL legs: SystemSetting/UserSettings/SmtpConfig/
  AuthSettings/LandingPage/CmsPage/FeedConfig/Media rows,
  column shapes vs DDL at golden pass; storefront config
  composition (getStorefrontConfig ~450 lines: payment
  options, systems, footer resolve/migrate/validate),
  branding/PWA manifest+icon rendering, footer-config module.
- Encryption legs: AES-256-GCM ivHex:tagHex:cipherHex +
  key chain (APP_ENCRYPTION_KEY hex, legacy scrypt fallback
  decrypt-only) — dep pin + golden vectors owed; SMTP
  password lazy legacy migration; top-up/balance legs.
- Media ingest/storage/derivatives/backfill/reprocess jobs,
  multipart upload handling, secure URL fetch (SSRF rules),
  resize processing (sharp benchmark gate), feed generation
  (catalog XML/CSV per platform, token auth), CMS system-page
  seeding, guard metadata is guard-lane seam.
- sanitize cap: Node UTF-16 slice(0,300) vs Rust chars —
  divergence only for astral chars near cap, pin at golden.

## Wave 13 lane B — SQL legs
Node evidence: main controllers/services/drizzle repos fetched
2026-12-22 (landing/cms/media/settings/system/smtp/auth/block/feed).
- Settings 39/56 implemented: system getAll (presence-only SQL,
  secret values never selected, smtp_pass mask, family strip),
  set key (role/feature gates, keep-on-empty secret), inventory,
  legacy smtp get/put; user settings get + 5 puts (own-scoped,
  profile fallback); smtp-settings get (hasPassword only,
  balance platform seam absent = Node best-effort error shape) +
  put (SAAS/display; BYO switch/connection change = verify+cipher
  seam 501); auth-settings get/upsert behind SecretCipher seam
  (mask preserved, bin None); block get/put (defaults deep-merge);
  landing 9/9 CRUD/publish/preview/published; cms 8/8 (media-meta
  seam absent = stored page, Node failure-safe fallback); feed
  config list/create/update/regenerate/logs (token 32B hex).
- Settings 501 (17): branding/footer/storefront/storage/PWA x6
  composition, smtp test x2 + topup, feed catalog/preview/taxonomy.
- Media 11/26 SQL: list (filters/category), get, attachments
  (product/combo/category names; variant name leg missing),
  updateMeta, move (logical), attach/detach, folders
  list/create/rename/delete. Seam-implemented 3: delete,
  bulk-delete, rename behind MediaStorage (bin None = 501 after
  conflict/validation gates, never fake). 501 (12): files
  delivery, resize processing, reprocess/backfill x3/migrate/
  recover/reprocess-failed, upload x3.
- tenant_id binds `$n::uuid` throughout; no live-DB proof,
  column shapes from Node drizzle repos, verify at golden.
  Gaps: feed logs table shape via to_jsonb (pin at golden),
  custom-code entitlement on landing serving, footer/branding
  composition, encryption/storage/verify/balance seams unwired.

## Wave 18 lane A — media upload ingest
Node evidence: upload.controller + media.service ingestFromMulter
+ storage.service upload/storage-keys (main, fetched 2026-12-22).
- POST /api/upload/image + /api/upload/images implemented:
  in-order multipart (folder field stream position honoured in
  bulk), controller gate order mime-family → 15MB → magic bytes
  (domain validate_upload), sha256 dedup returns existing Media
  row, storage key tenants/<tenant>/<category|media>/<folder>/
  <uuid|sanitised-name><mime-ext> (inbox refine images/voice),
  filename collision -1/-2 loop, put via MediaStorage seam
  (None = honest 501 before any write), Media row insert,
  url /api/files?key=<encoded>, response {id,url,filename,size,
  mimeType}; bulk {data:[{ok,originalname,...}|{ok:false,error}]},
  20-file cap entry error, no-file 400 Node messages.
- Derivatives behind MediaDerivatives seam in MediaState; bin
  None = upload succeeds, processing not queued (logged; Node
  schedule failure also non-fatal). Media-queue producer wiring
  + reprocess/backfill/resize/files-delivery still 501.
- Gaps: uploadedBy = tenant profile id (Node userId; verify at
  golden), Media insert column defaults (processingStatus)
  assumed DB defaults, multipart no nested/RFC5987, body fully
  buffered (15MB/file gate after parse; axum body limit = bin
  default — verify), no live DB/storage proof. Parity tick 0.

## Wave 24 lane A — settings 15 + media 8 + tracking 8
Node evidence: system-settings controller/admin-pwa/footer-config,
feed controller/service, media controller/service/queue,
smtp-settings, tracking controller/capture/context/identity/
page-view/replay/monitoring (main, fetched 2026-12-22).
All 31 unconditional `not_yet` mounts replaced; no unconditional
501 mount remains in settings/media/tracking `mod.rs`.
- Settings: branding, footer-config, storefront, storage
  (presence-only, secret never selected), admin/storefront/
  inbox/POS PWA manifests, SMTP topup (platform proxy; 503 exact
  when PLATFORM_API_URL/INTERNAL_SERVICE_SECRET absent, amount
  forwarded as sent), feed catalog (gzip XML, exact decimal
  price text) / preview / taxonomy (5,595 rows embedded).
  Conditional seams: PWA icons 501 (image-render/sharp +
  storage-original absent; invalid kind 404 exact); SMS
  availability + platform OAuth absent = fail-closed
  (smsAvailable false, env-only social providers); storefront
  cache/media-meta absent (computed per request, `_mediaMeta`
  omitted); feed catalog tenant-scoped — central-host
  token→tenant resolution needs a system-lookup purpose outside
  lane scope (no tenant context = 404 "Feed not found").
  Footer starter/legacy ids are a per-build local sequence
  (Node module seq divergence, ids opaque).
- Media: files delivery (HMAC signature, sensitive categories
  signature-only as Node actually calls it, denied = 404;
  storage seam absent = conditional 501; byte seam cannot
  represent Node S3 presigned 302), reprocess / reprocess-failed
  / backfill / backfill-avif / backfill-derivatives /
  recover-stuck behind MediaDerivatives queue seam (absent +
  work present = 501 before any mutation; dry-run counts full;
  derivative deletion skipped when storage seam absent),
  migrate-orphans (known/local resolve + attachment sync exact;
  external http(s) ingest seam absent = counted failed, URL
  unchanged — Node ingest-failure path, never fake migrated).
  Deterministic id order where Node order unspecified.
- Tracking: events (opt-out cookie skip, unknown event success,
  capture failure success, snapshot+outbox exactly-once,
  DEDUPED marker, config snapshot token-stripped/secret
  presence-only, context fold with fbc precedence), context
  (merge rotating/static, sanitized URLs, failure swallowed),
  page-view (direct insert; Node 5s buffer is perf-only),
  identity (flag-gated externalId lazy assign + advanced-matching
  hashes; fbLoginId central-auth seam absent = omitted, Node
  no-client null), admin dead / replay / replay-bulk
  (status-guarded DEAD→PENDING + audit event; adapter version
  pinning warn-only in Node, no registry seam here), monitoring
  health (relay/dispatcher real counts; BullMQ/Redis seam
  absent = Node failure shapes redis connected:false, queue
  -1s reachable:false).
- tenant_id binds `$n::uuid` throughout touched files; secrets
  never selected/returned/logged (destination accessToken
  stripped in SQL, GA4/storage secrets presence-only).
- No live-DB proof; parity tick 0. Client IP from
  x-forwarded-for/x-real-ip headers (no ConnectInfo wiring).

## Wave 28 lane C delta (tracking)
Implemented: POST tracking/admin/delete erasure (snapshot/archive
identity scrub, context delete, profile externalId clear, one tx,
idempotent counts) and all 12 monitoring aggregates
(coverage/dedup/emq/failures/freshness/health-score/
mirror-capture/overview/purchase-reconciliation/quality/
timeline/watchdog) over snapshot/outbox/dispatch/context/
page-view/order facts in preset/hours/custom range. Previous
handlers returned the 501 body with HTTP 200; that bug is gone.
No live DB proof; monitoring shapes need golden verification.
