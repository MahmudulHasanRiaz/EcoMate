# EcoMate disaster-recovery runbook

Batch2. Covers what is backed up, the stated RPO/RTO, how to restore,
and the drill that proves it. Values marked *target* are objectives to
validate in drills, not measured guarantees.

## What is backed up

| Data | In-app `db_files` backup | Offline `scripts/backup.sh` |
|---|---|---|
| Tenant DB (`ecomate`) | `dump.sql` | `dump.sql` |
| Platform DB (`ecomate_platform`) | `platform.sql` (when `PLATFORM_DATABASE_URL` set) | `platform.sql` (when set) |
| Central auth DB (`ecomate_auth`) | `auth.sql` (when `AUTH_DATABASE_URL` set) | `auth.sql` (when set) |
| Uploads/media | included (content paths) | **not included** |
| Manifest | `backup-manifest.json` (`platformDumpIncluded`, `authDumpIncluded`, sizes) | `backup-manifest.json` (files, sizes, sha256) |

`db_only` in-app backups remain tenant-only by design. Uploaded
archives never auto-restore `platform.sql`/`auth.sql` (untrusted SQL);
replay those manually with `scripts/restore.sh` if needed.

Encryption: the offline script encrypts the whole archive with
AES-256-GCM when `BACKUP_ENCRYPTION_KEY` (32 bytes, 64 hex or base64)
is set — output `*.tar.gz.enc` + `.sha256` sidecar. Store the key
outside the backup (password manager / Portainer secret), never in
git or beside the archive. The in-app backup is not encrypted; rely
on storage-level protection (R2 bucket policy / disk encryption)
until that lands.

## RPO / RTO (targets)

- **RPO target: 24h** — bounded by the scheduled backup cadence.
  Tighten by scheduling `scripts/backup.sh` (or the in-app scheduled
  backup) more often; there is no WAL archiving/PITR today, so any
  loss window is "time since last successful backup".
- **RTO target: 4h** for a full-stack restore onto a fresh host
  (provision, restore 3 DBs + uploads, redeploy stack, smoke test),
  **1h** for a database-only restore on the existing host. Both are
  *targets* until a timed drill measures them — record drill times
  below and revise.

A backup that has never been restored is a hypothesis. The drill is
the backup.

## Restore — offline script (database only)

```sh
# 1. Stop writers (Swarm: scale services to 0, or stop the stack).
# 2. Verify + restore (destructive; CONFIRM is required):
CONFIRM=restore \
DATABASE_URL=postgresql://.../ecomate \
PLATFORM_DATABASE_URL=postgresql://.../ecomate_platform \
AUTH_DATABASE_URL=postgresql://.../ecomate_auth \
BACKUP_ENCRYPTION_KEY=... \
  sh scripts/restore.sh /path/to/ecomate-backup-<stamp>.tar.gz.enc
# 3. Restart services, then smoke-check (below).
```

Restore order is platform → auth → tenant, matching the in-app
restore. The script refuses to silently skip a dump whose URL env is
unset, verifies the `.sha256` sidecar when present, and decrypts
(with GCM tag verification) before extracting anything.

## Restore — in-app archive

Use the existing backup restore flow for `db_files` archives (it also
restores uploads and replays `platform.sql` + `auth.sql` first when
present and their URLs are configured). If `AUTH_DATABASE_URL` /
`PLATFORM_DATABASE_URL` is unset while the archive contains that
dump, the restore fails loudly instead of restoring half a system —
set the env and retry.

## Rollback (bad deploy, data intact)

Every app service image is `...:${IMAGE_TAG:-latest}`. Set
`IMAGE_TAG` to the previous known-good tag in the stack env and
redeploy. One tag covers all app services (per-service tags would
need nested compose defaults, which Portainer mangles), so rollback
is whole-stack. Database migrations are **not** rolled back by an
image rollback — if the bad deploy migrated, restore from backup.

## Monitoring

- Boot: production with `OPS_ALERT_EMAIL` or `SENTRY_DSN` unset logs
  `[PROD-ENV WARNING]` loudly (backend, worker, platform-api,
  auth-service). `DEPLOYMENT_ENV=production` must be set on the
  production stack or strict env validation stays off (also warned).
- Health: platform `GET /api/health` returns **503** with
  `status:"degraded"` when the primary domain is unhealthy and no
  fallback is configured (200 otherwise) — point uptime monitors at
  the status code.
- Metrics: backend + platform-api expose Prometheus `GET /metrics`
  (internal only). Alert rules live in `monitoring/alert-rules.yml`.
  There is no compose monitoring profile on purpose: Swarm ignores
  profiles, so a profiled Prometheus would deploy unconditionally.
  Run Prometheus/Alertmanager as a separate stack scraping
  `backend:4000/metrics` and `platform-api:4100/metrics`.

## Smoke checks after restore

1. `GET /api/health` on backend and platform-api → 200.
2. Console login (operator) and one tenant admin login work
   (proves `ecomate_auth` + platform + tenant DBs agree).
3. One tenant storefront loads with products and media.
4. Create a test order; confirm it appears in tenant admin.
5. Check queue depths / worker logs for stuck jobs.

## Drill (quarterly, and after any backup-path change)

1. Take a fresh backup (`scripts/backup.sh` with encryption on).
2. Restore it into throwaway databases (never production).
3. Time each phase; record date, archive, RPO observed (age of
   newest row vs backup time), RTO measured, and failures here.
4. Run the smoke checks against the restored copy.
5. Verify the encryption key from its stored location decrypts —
   a key that only exists in shell history is already lost.

| Date | Archive | RPO observed | RTO measured | Result / notes |
|---|---|---|---|---|
| _(first drill pending)_ | | | | |
