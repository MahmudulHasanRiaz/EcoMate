# Storage — signed URLs + categorized folder hierarchy (Slice 2)

Staging only. No production change. This document describes the state
after Slice 2; it is the migration guide for the rollout to staging.

## 1. Rule: no public URL is ever minted

Every file — R2 (Cloudflare), generic S3-compatible (e.g. local MinIO),
or local disk — is served ONLY through the signed delivery path:

| Driver | Delivery | TTL |
|---|---|---|
| R2 / S3-compatible | `GET /api/files?key=…` → 302 to a fresh SigV4 presigned URL against the **private** bucket | 15 min (900 s) |
| Local | `GET /api/files?key=…&exp=…&sig=…` (HMAC-SHA256) → streamed by the API | 15 min (900 s) |
| External push (Woo/Shopify/bridge) | `StorageService.signStoredUrl(url, 3600)` — same mechanisms, 1 h TTL | 1 h |

Persisted `Media.url` is the **stable** delivery URL
`/api/files?key=<url-encoded key>` — never an expiring signed URL
(a signed URL persisted in the DB would break product images 15
minutes after upload). The delivery endpoint enforces access; the
signed URL is minted at read/push time only.

Signing secret chain (local HMAC): `STORAGE_SIGNING_SECRET ||
BACKUP_DOWNLOAD_SECRET || JWT_SECRET`. Local signing fails closed
with a clear error when none is configured.

`GET /api/files` is `@Public` by design — the signature / capability
URL **is** the authorization, like a presigned S3 URL. Rules
(`canServeMediaFile` in `apps/backend/src/storage/storage-keys.ts`):

- A valid signature serves any key.
- `platform/*` is public by design (landing / branding assets).
- Tenant media is served by unguessable capability URL.
- Sensitive categories (`courier-settlement`, `cvs`, `backups`) need a
  signature OR authenticated staff of the owning tenant.
- Denied and missing files both return 404 (no enumeration oracle).

## 2. New folder hierarchy

New uploads are written under a categorized key scheme
(`buildStorageKey` in `apps/backend/src/storage/storage-keys.ts`):

```
tenants/{tenantId}/
  products/                 product / variant / combo / category images
  branding/                 storefront + system branding (logo, banner, favicon, og)
  inbox/
    images/                 live-chat image/video attachments
    voice/                  live-chat voice-note attachments
  orders/                   order attachments / proofs
  customers/                customer uploads
  categories/               category images
  combos/                   combo images
  media/                    generic tenant media (default)
  courier-settlement/       settlement files (sensitive)
  cvs/                      staff CVs (sensitive)
  derivatives/              resized variants (derivatives/<mediaId>/<size>.webp|avif|jpg)
  backups/                  tenant backups (sensitive)
platform/
  branding/                 platform / landing branding
  media/                    generic platform media
```

`Media.folder` (the DB column) stays authoritative for browsing;
the physical key is write-time placement. Inbox note: the storage
layer splits `inbox` into `inbox/images` vs `inbox/voice` by MIME
(`refineInboxFolder` in `storage.service.ts`), but the `Media.folder`
column still records `inbox` for live-chat uploads — the operator
view derives the folder from the URL, so the two can disagree
(`inbox` vs `images`/`voice`). Fix: pass `inbox/images` /
`inbox/voice` by attachment kind at the `visitorUpload` call site
(one line; follow-up, not done in this slice).

## 3. Legacy keys — read forever, never written

These pre-slice key forms stay readable (read / readStream /
`readMediaOriginal` / purge enumeration / restore repair):

| Legacy form | Meaning |
|---|---|
| `t/{tenantId}/…` | Phase-8 tenant prefix |
| flat `*.jpg` / `*.png` / … | pre-prefix uploads |
| `derivatives/<mediaId>/<size>.*` | resized variants |
| `courier-settlement/<sha>-<file>` | settlement files |
| `private-local/…`, `private-r2/…` | backups, `private-local/cvs/` |
| `backups/…` | backups |
| `/uploads/…` URLs | legacy local public URLs |
| `https://<r2-public-base>/…` URLs | legacy R2 public URLs |

`categorizeStorageKey()` rewrites legacy keys **on write only**.
`storageKeyFromUrl()` parses all forms (stable `/api/files?key=…`,
legacy `/uploads/…`, legacy R2 public-base, R2/MinIO presigned and
direct URLs — path-style bucket stripping included).

## 4. `/uploads` static serving — strict by default

`apps/backend/src/tenancy/uploads-access.ts` now denies:

- `tenants/…` and `platform/…` — always.
- `t/<uuid>/…` and legacy flat keys (incl. flat `derivatives/`) —
  always, **unless** `STORAGE_LEGACY_PUBLIC_UPLOADS=true`.
- Sensitive prefixes (`backups`, `private-local`, `private-r2`,
  `courier-settlement`, `cvs`) — always, even inside the window.

### Rollout order (staging)

1. Deploy with `STORAGE_LEGACY_PUBLIC_UPLOADS=true` **or** run the
   re-key backfill first (copy every legacy object to its
   `tenants/{id}/…` key and update `Media.url` to
   `/api/files?key=…`). The backfill is the preferred path.
2. Verify a sample of pre-change product / branding images renders
   through `/api/files`.
3. Flip the window off (`STORAGE_LEGACY_PUBLIC_UPLOADS` unset/false).
   After this, any still-legacy URL 404s — that is the intended
   fail-closed state, not a bug.

Without either step, existing staging images 404 after deploy.

## 5. Configuration changes

- `storage_r2_public_url` is now **legacy only** — optional, never
  required, parsed only when reading pre-slice media. The R2 tab in
  admin storage settings says so.
- `StorageConfig.provider` is `'local' | 'r2' | 's3'` (`r2` =
  Cloudflare R2, `s3` = generic S3-compatible e.g. MinIO, one code
  path via `isS3Provider()`). Unknown values normalize to `local`
  (fail closed).
- Admin settings gained a third tab, **S3 / MinIO**, reusing the
  endpoint / bucket / key fields.
- The R2 bucket (and any MinIO bucket) **must be private**.
- CSP (`apps/backend/src/main.ts`): `*.r2.cloudflarestorage.com`
  added to `imgSrc` / `connectSrc` for presigned R2 delivery. If a
  MinIO / custom S3 endpoint is browser-reachable, ops must add its
  host to the CSP; if the endpoint is NOT browser-reachable, the
  `/api/files` 302 cannot be followed — use the local driver or a
  public endpoint instead.

## 6. What changed, file by file

- `apps/backend/src/storage/storage-keys.ts` (new) — pure key/URL
  helpers: `buildStorageKey`, `parseStorageKey`,
  `categorizeStorageKey`, `storageKeyFromUrl`, `buildFileUrl`,
  `signLocalMediaUrl`, `verifyLocalMediaSignature`,
  `canServeMediaFile`, `legacyPublicUploadsEnabled`,
  `tenantStoragePrefixes`, `normalizeStorageFolder`.
- `apps/backend/src/storage/storage.service.ts` — uploads return
  `buildFileUrl(key)`; `createSignedUrl` (SigV4 / HMAC) and
  `signStoredUrl`; provider `r2 | s3`; public URL optional; tenant
  purge covers both `tenants/{id}/` and `t/{id}/` prefixes.
- `apps/backend/src/media/media-file.controller.ts` (new) —
  `GET /api/files`; registered in `media.module.ts`.
- `apps/backend/src/tenancy/uploads-access.ts` + `main.ts` — strict
  guard + `STORAGE_LEGACY_PUBLIC_UPLOADS` window; CSP update.
- `apps/backend/src/stores/sync/push-media.service.ts` — relative
  entries are signed (1 h) instead of absolutized as public
  `/uploads/` URLs; fails closed when storage/signing is unavailable.
  `stores.module.ts` provides `StorageService`.
- `apps/backend/src/media/tenant-media-categories.ts` — derive
  functions understand `/api/files?key=…` and the `tenants/<id>/`
  prefix; `tenantMediaUrlSegments` strips the `/uploads/` root and
  rejects raw `.` / `..` traversal.
- `apps/backend/src/media/media-queue/media-queue.service.ts`,
  `apps/backend/src/backup/backup.service.ts`,
  `apps/backend/src/system-settings/system-settings.controller.ts` —
  derivative cleanup, restore repair and the PWA icon source accept
  the new URL form.
- `apps/admin/src/features/settings/storage/storage-settings.tsx` —
  R2 Public URL relabelled legacy/optional; S3 / MinIO tab added.
- `apps/backend/package.json` — `@aws-sdk/s3-request-presigner`
  added (lockfile churn: 78 added / 62 removed / 264 changed).

## 7. Unchanged on purpose

- `apps/platform-api/src/media/` (second storage implementation) —
  its public-by-id model (`GET /api/public/media/:id`, unguessable
  id) is intentional; the R2 driver there is a fail-closed stub and
  cannot mint a public URL. Not changed.
- Push-media: absolute legacy R2 public URLs still pass through
  (HEAD-checked). They are legacy persisted data; a future re-key
  backfill replaces them with signed URLs at push time.
- No API-time minting in product / inbox serializers — the stable
  delivery URL is what makes rendering work without frontend changes.

## 8. Tests

- `src/storage/storage-keys.spec.ts` — 24 tests (key builder,
  legacy parsing, local HMAC sign/verify, delivery rules).
- `src/storage/storage.service.spec.ts` — 9 tests (R2 without public
  URL, provider `s3`, SigV4 minting, HMAC signing, fail-closed).
- `src/storage/storage-tenant-media.spec.ts` — folder placement,
  rename, R2 purge of both prefixes.
- `src/tenancy/uploads-access.spec.ts` — 22 tests (strict rules +
  window behaviour).
- `src/media/tenant-media-categories.spec.ts` — new `/api/files?key=…`
  derive cases + pre-existing traversal / segment expectations.
- `src/stores/sync/__tests__/push-media.service.spec.ts` — 33 tests
  (relative entries signed with 1 h TTL, never absolutized public).
