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

## Not yet (honest remainder)

- Data plane: full-copy segment export/import reusing the tenant-backup
  catalog in migration mode (no secret redaction, tenant_id rewrite,
  auth/password-hash transfer), delta watermark + tombstones, cutover,
  target snapshot/auto-rollback wiring, `.ecomate` download/upload
  endpoints, chunk transfer endpoints.
- Platform seed/console entry so the feature can be granted per
  subscription (catalogue entry landed; grant surface pending).
- Staging deploy + live proof (grant feature to a test tenant, issue
  link, claim, revoke/extend, locked tenant refused, admin refused).
