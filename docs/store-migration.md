# Store Migration — Single ↔ Multi

Boss order 2026-12-21. Shared protocol spec (multi side owns it, single
side implements against it): `~/workspace/ecomate-migration-protocol/SPEC.md`
in the operator workspace; protocol code in
`apps/backend/src/tenant-migration/migration-protocol.ts` and
`migration-package.ts` is the executable contract.

## Rules

- Beside Backup in tenant admin settings (`/mon/settings/migration`).
- Feature `store_migration`: **default locked in ALL plans/packages**.
  Unlock only by per-subscription grant/override from the console,
  anytime. No plan seed grants it.
- Only the tenant **Super Admin** runs it (API role gate on every route;
  plain admin is not enough).
- Both directions, same protocol: online live (full copy → delta →
  short cutover) and encrypted signed `.ecomate` file download/upload,
  chunked/resumable for large data.
- Everything migrates, including password hashes and
  gateway/courier/SMTP secrets — **encrypted only**, never plaintext on
  the wire, at rest, or in logs. (Tenant backup redacts secrets;
  migration deliberately does not, because the target must keep working.)
- Replace is the default mode; Merge is explicit.
- Secured migration URL with embedded code: selectable validity
  1/6/12/24/72h, extendable mid-transfer, single-use, revocable. Only
  the sha256 of the code is stored.
- Target takes a snapshot before applying; failure auto-rolls back.
- SEO redirect map and external-connections reconnect checklist are
  part of the manifest. Source is never mutated. Audit both sides.

## Phase 1 (this packet)

- Protocol + package crypto (AES-256-GCM + Ed25519 signature, scrypt
  passphrase/session secret), chunk plan/resume, link token lifecycle,
  redirect map, reconnect checklist — unit-tested.
- Job/link tables (`20261221010000_tenant_migration`, RLS FORCE),
  superadmin + feature-gated API: list, create link, extend, revoke,
  claim (single-use).
- Admin page beside Backup; nav/route fail closed without the feature.

## Data plane (2026-12-21 packet)

- Full-copy export/import reusing the tenant-backup catalog in
  migration mode: secret columns carried (encrypted package only,
  never redacted, never logged), tenant_id rewritten to the target,
  staging-table apply in one transaction, count verification.
- Replace (default) and Merge (PK-conflict keep-target) modes.
- Chunked resumable transfer both ways: package chunk download,
  upload chunks with per-chunk sha256 + missing-chunk bitmap,
  idempotent re-upload, conflict on different bytes.
- Delta: change-log triggers + tombstones, collapsed batches sealed
  in an encrypted package, upsert/delete apply, cutover marker.
- Target snapshot before import (secrets included, server-key sealed),
  auto-rollback on apply failure, manual rollback endpoint.
- Endpoints under `/tenant-migration/:id/…` (export, package/chunks,
  upload, import, rollback, delta/*, cutover), same superadmin +
  feature gate. Schema: `20261221020000_tenant_migration_data_plane`.

## Not yet (honest remainder)

- Auth identity/password-hash transfer: auth tables are
  platform-global (no tenant_id), so the catalog cannot carry them;
  needs a dedicated identity packet both sides.
- Package assembly is in-memory (phase-1 package format); very large
  stores need the frame-streaming format from SPEC §6.
- Delta trigger install needs DDL rights on the tenant role; if the
  role cannot create triggers it fails closed (operator grant).
- Merge slug/customer dedupe beyond PK conflict, redirect generation
  on slug change, admin UI wiring for data-plane actions.
- Staging deploy + live end-to-end proof (export -> import -> counts,
  delta during copy, rollback) — not yet run.
