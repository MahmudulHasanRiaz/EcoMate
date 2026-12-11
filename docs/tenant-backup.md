# Tenant Backup — design & operations

Status: enforcement wired 2026-12-10. The `db_backup` feature / `db-backup`
add-on (placeholder 199 BDT/month, console-editable) is public; backup,
download and restore endpoints are gated on it. This document is the ops
contract for the schema + feature slice; the archive format itself lives in
`apps/backend/src/backup/backup-archive.ts`.

## What a backup is

One `BackupJob` row per backup, tenant-scoped (RLS `tenant_id`). A job is
`manual` or `scheduled`, scope `db_only` or `db_files`, and moves through
`pending → running → completed | failed` (`restoring` during a restore).
The archive contains a manifest (`backup-manifest.json`: format, version,
entries, checksums), the tenant database dump, and — for `db_files` — the
tenant's content files. The manifest is also copied onto the job row
(`manifest` Json) so listing/inspection never opens the archive.

Job fields added 2026-12-10 (`20261210130000_tenant_backup_fields`):
`progress` (0–100) and `stage` (`dumping | archiving | encrypting |
uploading | restoring | verifying`) drive the admin progress UI;
`createdBy` is the triggering user id (null = scheduled/system);
`expiresAt` is the retention deadline (null = keep).

## Encryption key

Archives are encrypted at rest with a platform key supplied via env:

```
TENANT_BACKUP_ENCRYPTION_KEY=<long random secret string>
```

- Set it in the deployment environment (Portainer stack env) on the tenant
  API **and** worker — both create and restore archives. Never commit it,
  never put it in the database or the console.
- The AES-256 key is SHA-256 of this string. If it is unset, the service
  falls back to `INTERNAL_SERVICE_SECRET`; with neither set, backup
  creation fails closed, never writing a plaintext archive.
- Losing the key makes every existing archive unrestorable. Back the key
  up with the platform secrets, separately from the backup storage.
- Rotating the key only affects new archives; old archives stay readable
  only while the old key is retained. Do not rotate without a re-encryption
  or dual-key plan.

## Retention

At most 10 unlocked manual backups are kept per tenant and manual backups
expire 30 days after creation (`expiresAt`); enforcement runs after each
completed backup. `locked` backups and pre-restore safety snapshots are
exempt from both limits until unlocked/removed.

## Restore semantics

- Restore is destructive and tenant-scoped: it replaces **that tenant's**
  data with the archive contents. Other tenants, the platform database
  (billing, plans, add-ons) and the auth database are never touched by a
  tenant restore.
- Before restoring, a safety backup of the current state is taken, so a
  bad restore can itself be rolled back.
- The archive is verified before anything is applied: manifest format/
  version, entry paths, sizes and checksums. A corrupt, foreign-tenant or
  unsupported-version archive is rejected without partial application.
- Restoring does not resurrect deleted platform-level state: subscription,
  feature grants, custom domains and credentials stay as they are now, not
  as they were at backup time. Data created after the backup (orders,
  customers, stock movements) is lost — that is the point of a restore,
  and the UI must say so before confirming.
- Legacy archives without a manifest are not restorable through the tenant
  UI; they are an operator-only recovery path.

## Exclusions

Never included in a tenant backup: other tenants' data, platform/auth
database contents, environment variables and secrets (including
`TENANT_BACKUP_ENCRYPTION_KEY` itself), Redis/cache and queue state,
logs, and derived data that can be rebuilt (search indexes, analytics
rollups). Courier/payment provider state lives with the provider; a
restore does not rewind it, so consignments and payments made after the
backup still exist externally and may need manual reconciliation.

## Operations checklist

1. Set `TENANT_BACKUP_ENCRYPTION_KEY` on tenant-api + tenant-worker.
2. Deploy: backend migration `20261210130000_tenant_backup_fields` and
   platform migration `20261210120000_db_backup_addon_public` (flips the
   existing `db-backup` add-on row public; the seed is create-only).
3. Verify in console: Database Backups add-on is public, price 199
   placeholder until Boss sets the real price.
4. Smoke test on staging: grant `db_backup` to a test tenant, run a manual
   backup, watch progress/stage, download, restore, confirm data round-trip
   and that a tenant without the feature is refused.
