# WAL archiving / PITR design — DEC-27 RPO ≤5min, RTO ≤2h (Packet34 Batch C prep, 2026-12-17)

**Prep only. Nothing here is wired, deployed, or live.** No compose/env/
Portainer/monitoring file was edited by this batch; §11 lists the exact
shared-file changes a later, Boss-approved implementation packet must make.
Companions in `wal-pitr/` (all unwired, dry-run by default):
`verify-cluster.sh`, `pitr-restore-drill.sh`, `postgres-wal.conf.example`,
`wal-g.env.example`, `alert-rules-wal.yml.example`.
Source context: PACKET-33-REPORT, SOAK-RUNBOOK-DEC27 §5,
`backup-rpo-rto-drill.sh`, `docs/dr-runbook.md`, `scripts/backup.sh` /
`restore.sh`, compose `postgres` service, T1-CONNECTION-BUDGET.

## 0. Honest current state (measured in mirror, not assumed)

- **DEC-27 backup bound is NOT met today.** RPO target in
  `docs/dr-runbook.md` is **24h** (daily scheduled `pg_dump`, cron
  `0 2 * * *` Asia/Dhaka per runbook 06, retention daily 7 / weekly 4 /
  monthly 3 / yearly 1), RTO target 4h full-stack / 1h DB-only, both
  *targets*: dr-runbook drill table is empty ("first drill pending").
  The only measured restore (runbook 06, 2026-11-17) was 6.0s on
  seed-size DBs (85 KB tar) — not evidence for production size.
- **No WAL archiving exists:** grep of compose/docs/scripts/monitoring/
  .env.example/portainer for `wal-g|pgbackrest|archive_mode|
  archive_command|wal_level|pg_basebackup|barman` = **1 hit**, a prose
  note in runbook 06 saying PITR was deferred 2026-11-17. No
  `archive_*` setting, no base backup, no PITR restore path.
- What exists and stays: in-app `db_files` backup (tenant+platform+auth
  dumps + uploads, R2 via `BACKUP_R2_ENDPOINT/ACCESS_KEY/SECRET_KEY/
  BUCKET` on tenant-api, compose:820-823) and offline
  `scripts/backup.sh` (3 pg_dumps + manifest, optional AES-256-GCM via
  `scripts/backup-crypto.mjs`, key `BACKUP_ENCRYPTION_KEY` 32 bytes).
  PITR **complements, never replaces** these: PITR is cluster-wide
  all-or-nothing (cannot restore one DB or one tenant from it);
  logical dumps remain the per-DB/per-tenant and second-copy path.
- Postgres today: `postgres:16-alpine`, one `postgres` service
  (compose:100-136), `max_connections=300`,
  `shared_preload_libraries=pg_stat_statements`,
  `log_min_duration_statement=500`, `statement_timeout=30000`,
  volume `postgres-data:/var/lib/postgresql/data`, limits **1.0 CPU /
  1024M**, `POSTGRES_DB=ecomate` default; platform DB created by
  platform-api startup (compose:122-124). No `wal_level` set → PG16
  default `replica` already; `archive_mode` default `off`.

## 1. Target architecture (recommendation: WAL-G, custom postgres image)

Options considered:

| Option | How | Verdict |
|---|---|---|
| **A. WAL-G in custom postgres image** | `FROM postgres:16-alpine` + pinned WAL-G binary (checksum-verified in CI); `archive_command='wal-g wal-push %p'`; scheduled `wal-g backup-push $PGDATA`; R2 via S3 API; libsodium client-side encryption; `delete retain` for retention | **Recommended.** Single binary, R2-native, encryption before upload, delta backups available later, retention chain handled. Cost: we own a postgres image build (CI + pin + upgrade cadence) and R2 secret enters the postgres container (mitigate: prefix-scoped token, §6) |
| B. pgBackRest | stanza config, repo on R2, parallel backup/restore, strong verify | Solid but heavier config surface (stanza, repo host or in-image + TLS certs for async archiving) for one 1-CPU cluster; revisit if restore parallelism becomes the RTO bottleneck |
| C. Native `archive_command` → shared volume + rclone/aws-cli sidecar shipper | stock image unchanged; archive success = local copy, sidecar uploads to R2 and deletes | No custom image, but RPO proof weakens: `pg_stat_archiver` then proves only local copy, off-host lag needs separate shipper metrics; two moving parts own the chain; retention/GC hand-rolled. Fallback only if Boss rejects custom image |
| D. `pg_receivewal` streaming sidecar | near-zero lag WAL stream to sidecar disk, then ship | Best RPO, worst failure story: sidecar disk is a single point until shipped; still needs base backups + shipping + GC. Overkill for a 5-minute bound |

RPO math for A: `archive_timeout=60s` forces a WAL segment switch at
most 60s after WAL is written (idle cluster writes nothing → nothing
to lose). Worst-case loss window = 60s (unswitched segment) + segment
upload time (16MB segment, zstd-compressed, R2 PUT) + one retry.
Budget: **≤120s expected, alarm warn >120s, crit >240s — page before
the 300s DEC-27 bound breaks** (§7). RTO math is size-dependent and
currently **unmeasured**: cluster size and WAL rate are unknowns to
measure first (§9 step 0 queries); §8 gives the phase budget that must
sum ≤2h in the staging drill before any production claim.

## 2. Postgres settings (restart-required; staging first)

Full commented set: `wal-pitr/postgres-wal.conf.example`. Summary —
appended to the existing compose `command:` list, existing four `-c`
settings unchanged:

- `wal_level=replica` (explicit; already the PG16 default, pin it so a
  future default change cannot silently break archiving)
- `archive_mode=on` (**restart-required**, as is `wal_level` change)
- `archive_command=/usr/local/bin/wal-g wal-push %p`
- `archive_timeout=60` (seconds; the RPO knob — 60, not 300: leaves
  240s of upload/retry headroom inside the 5-minute bound)
- `max_wal_senders=3` (base backup 1 + headroom; default 10 is
  unbudgeted — §5)
- `wal_keep_size=1024` (MB; local buffer so a short R2 outage does not
  force WAL recycling before archiving catches up — does **not** cap
  archiver retention, see disk-fill failure mode §10)
- `wal_compression` — **verify first** (`SHOW wal_compression;` and
  build support for `zstd`/`lz4` in the alpine image); start `off`
  (WAL-G compresses on upload anyway), enable only on measured CPU
  headroom — postgres has 1.0 CPU total.
- `checkpoint_timeout` / `max_wal_size`: leave defaults until WAL rate
  is measured; base-backup duration, not checkpoint tuning, is the
  first-order term.

Enabling = postgres restart = brief DB downtime for every service on
that stack. Staging restart window first; production is its own
Boss-approved window (§12). `archive_command` runs as the `postgres`
OS user inside the container; WAL-G env (§6) must be in that
container's environment — today it receives only `POSTGRES_*`.

## 3. Base backups

- `wal-g backup-push /var/lib/postgresql/data` **daily**, staggered
  from the existing 02:00 Dhaka pg_dump (propose 03:30 Dhaka), run
  from a scheduler that already exists (host cron / Swarm job /
  in-app scheduler — Boss decision §12; WAL-G has no scheduler).
  Start with **full backups only, no delta**: delta chains shrink
  storage but lengthen and complicate restore; enable delta only
  after a full-backup drill passes and storage cost (§9) justifies it.
- A base backup is only usable with its WAL chain from backup start
  LSN; WAL-G's sentinel + `backup-list` is the catalogue. Verify
  weekly: `wal-g backup-list` newest ≤26h old + a `wal-fetch` of the
  newest segment succeeds (read-only proof the chain head exists).
- Base backup reads the whole data directory: on 1 CPU / 1024M cap
  WAL-G concurrency low (`WALG_UPLOAD_CONCURRENCY`, tar concurrency)
  and measure app p95 during the staging base backup; if it hurts,
  move the window, do not raise concurrency.

## 4. Retention

- Keep **7 daily full base backups** + all WAL from the oldest kept
  base backup's start, **plus 1 extra day of WAL buffer**:
  `wal-g delete retain FULL 7 --use-sentinel-time` (dry-run first;
  `--confirm` only in the scheduled job after staging proof).
  PITR window = 7 days. Longer history stays with the existing
  logical retention (weekly 4 / monthly 3 / yearly 1) — PITR is for
  operational recovery, not archive.
- Retention deletion is the most dangerous scheduled command in this
  design: wrong prefix = deleted recovery chain. Guards: separate
  bucket/prefix per environment (§6), token scoped to that prefix,
  delete job logs its dry-run output before confirming, and the
  weekly verify (§3) alarms if the newest base backup vanishes.
- R2 lifecycle rule as backstop only: abort incomplete multipart
  uploads after 7 days. **No lifecycle expiry on WAL/base objects** —
  WAL-G retention owns deletion; a bucket rule expiring WAL under a
  kept base backup silently breaks PITR.

## 5. Connection budget (DEC-11: PgBouncer still post-migration)

From T1-CONNECTION-BUDGET: `max_connections=300`, planned ceiling
**240** (≥20% headroom), steady pool ceilings **157 today**
(tenant-api 60 + tenant-worker 60 + saas-api 10 + auth 10 + go-api 16
+ exporter 1), **197** with Drizzle flag-on (+40). PITR adds, worst
case concurrent:

| Consumer | Conns | Note |
|---|---|---|
| Archiver process + `archive_command` subprocess | 0 | background process; WAL-G wal-push opens no PG connection |
| `wal-g backup-push` | 2 | 1 replication (walsender) + 1 regular SQL connection |
| Weekly verify / archiver-age check | 1 | short-lived, read-only |
| **Total PITR reserve** | **3** | 197 + 3 = **200 ≤ 240 planned ceiling** ✓ |

`max_wal_senders=3` (§2) caps replication slots inside that reserve;
if a replication slot is ever used for base backup, also set
`max_slot_wal_keep_size` so a dead slot cannot fill the disk.
Base backup must not run during a deploy overlap or migration boot
(transient consumers in T1 §3) — schedule separation, §3.

## 6. Off-host storage + encryption + secrets

- **Separate R2 bucket per environment** (propose `ecomate-pitr-staging`,
  `ecomate-pitr-prod`), prefix per cluster inside it. Do **not** reuse
  the in-app backup bucket/token (`BACKUP_R2_*`): different blast
  radius, different retention owner. New companions (names in
  `wal-pitr/wal-g.env.example`): `WALG_S3_PREFIX=s3://<bucket>/<prefix>`,
  `AWS_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`,
  `AWS_REGION=auto`, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`
  (WAL-G reads AWS names), `WALG_COMPRESSION_METHOD=zstd`,
  `WALG_LIBSODIUM_KEY` (+ transform), concurrency caps.
- Token scoped to the one bucket/prefix, read/write/delete only there.
  It will live in the postgres container env (Portainer stack env /
  secret) — that is the accepted cost of option A; scoping is the
  mitigation. Never in git, never beside the backups.
- **Encryption: WAL-G libsodium, client-side, before upload** — R2
  sees ciphertext. Key is **separate** from `BACKUP_ENCRYPTION_KEY`
  (logical dumps) so one leak does not expose both copies. Custody:
  Portainer secret + offline copy in Boss's password manager; drill
  (§8) must decrypt from the stored copy, not shell history.
  Rotation = new key + new prefix + new base backup; old key retained
  until old retention expires. **Lose the key = lose the PITR chain**
  (logical dumps remain).
- In transit: R2 endpoint is HTTPS. At rest in R2: ciphertext +
  bucket policy private, no public access, no custom domain.

## 7. Alarms (`pg_stat_archiver` + dead-man checks)

Unwired rules: `wal-pitr/alert-rules-wal.yml.example` (for
`monitoring/alert-rules.yml` `ecomate-data` group in the implementation
packet; exporter is postgres-exporter v0.17.1, monitoring compose —
custom queries for `pg_stat_archiver` may be needed, verify metric
names on staging before trusting any rule).

Alarm logic must not page on an idle cluster: `last_archived_time`
age grows unboundedly when nothing is written. Page on **pending**
work, not age alone:

- **Warn:** `archive_status/*.ready` count ≥2 for 2m, OR
  (archiver age >120s AND current WAL LSN is >1 segment ahead of
  `last_archived_wal`), OR `failed_count` increased in 5m.
- **Crit:** ready count ≥4, OR (age >240s AND pending segments >0),
  OR `failed_count` increased ≥3 in 5m, OR `archive_mode != on`
  while PITR is declared enabled (config drift), OR newest base
  backup age >26h (dead-man: scheduler/backup silently dead), OR
  `pg_wal` filesystem free <15% (existing disk alert covers the host;
  add pg_wal-specific check if it is a separate volume — today it is
  inside `postgres-data`).
- Every alarm names the runbook section (§10 failure modes). Alarm
  channel = existing Alertmanager route (Boss confirms §12); an
  unrouted alert is no alert.

## 8. Restore + drill (proves RPO and RTO; staging/throwaway only)

Companion: `wal-pitr/pitr-restore-drill.sh` (dry-run default, refuses
production targets) + existing `backup-rpo-rto-drill.sh` checklist.
Restore procedure (throwaway host/container, never over production):

1. Fetch chosen base backup: `wal-g backup-fetch <datadir> <backup-name>`
   (decrypts with the stored libsodium key).
2. Configure recovery in the restored datadir:
   `restore_command='wal-g wal-fetch %f %p'`,
   `recovery_target_time='<T0 UTC>'`, `recovery_target_action='promote'`,
   `recovery_target_timeline='latest'`; create `recovery.signal`.
   Archive settings **off** on the restored copy until promoted and
   verified (a drill copy must never archive into the real prefix —
   separate prefix or `archive_mode=off`).
3. Start postgres (same major 16, custom image or stock — WAL replay
   needs no WAL-G in-image except `restore_command`), replay to T0,
   promote. Timeline forks at promotion: the restored cluster is a
   new timeline; it can never rejoin the source chain.
4. Verify: sentinel rows present in **all three DBs** at the same
   PITR point (§9), `pg_is_in_recovery()=false`, RLS coverage check,
   grants for app roles, then dr-runbook smoke checks (health 200,
   console + tenant login, storefront, test order, queue depths)
   against the restored copy.
5. Time every phase: fetch, restore/extract, WAL replay, boot,
   smoke. **Pass = RPO observed ≤5min AND total RTO ≤2h** (DB-only
   and full-stack recorded separately; DEC-27 bound is backend).
   Phase budget to beat: fetch+extract ≤60m, replay ≤30m, boot+smoke
   ≤30m — if fetch alone busts it at staging size, delta/parallel
   restore (option B) or a warm standby becomes a Boss decision, not
   a silent hope.
6. Record in dr-runbook drill table (date, base backup, RPO, RTO,
   failures). Repeat quarterly + after any backup-path change +
   before production enable. Production restore itself stays
   Boss-approved, scratch-first (runbook 06 rule).

Sentinel method: write timestamped sentinel rows in tenant + platform
+ auth (staging test tenant / throwaway tables), note wall-clock T0
UTC, wait ≥1 archive cycle, record archiver age → RPO evidence; then
restore to T0 and find all three sentinels. Cross-DB sentinel
agreement at one T0 is the proof one WAL stream covers all three DBs.

## 9. Verify 3 DBs = 1 cluster (per environment, before anything)

Compose evidence says one `postgres` service and DSNs built from the
same `POSTGRES_*`, but stack env can override DSNs — **verify on
staging, then separately on production (read-only), never assume.**
`wal-pitr/verify-cluster.sh` (dry-run prints the SQL; `--execute`
read-only, refuses production-labelled targets) checks per DSN
(tenant/platform/auth): `pg_control_system().system_identifier`
(**must be identical across all three**), `current_database()`,
`server_version`, `data_directory`, `wal_level`, `archive_mode`,
`archive_timeout`, `max_connections`, `max_wal_senders`; plus
`pg_stat_archiver` row and cluster size / WAL rate inputs for §9 cost:
`pg_database_size` per DB, `pg_wal_lsn_diff` sampled over 24h (or
`pg_stat_wal` counters) → WAL GB/day. If identifiers differ, the
design changes to per-cluster chains — stop and re-plan.

Cost model (R2 Standard, checked 2026-12-17: $0.015/GB-month,
rising to $0.0185 for new subscriptions 2027-01-01; free tier
10 GB-month + 1M Class A + 10M Class B/month; egress free —
https://developers.cloudflare.com/r2/pricing/):

- Class A ops: `archive_timeout=60` ⇒ ≤1,440 WAL segments/day ⇒
  ≤43,200 PUTs/month + base-backup multipart parts — far under the
  1M free tier even before compression reduces segment count under
  real load (segments switch on fill, not only timeout).
- Storage scenarios (retained = 7 full bases compressed + 8 days WAL;
  **illustrative until §9 measurements land**): 10 GB retained ≈ $0
  (inside free tier, if no other R2 use consumes it); 50 GB ≈
  (50−10)×$0.015 = **$0.60/month**; 200 GB ≈ **$2.85/month**.
  Egress on restore: free. Real number needs measured DB size +
  WAL GB/day + compression ratio from staging.

## 10. Failure modes + rollback

- **Archive command failing** (R2 down, token revoked, key wrong):
  postgres retries and **retains WAL in `pg_wal` indefinitely** —
  disk fills, then the DB stops. This is the top operational risk of
  turning archiving on. Defences: §7 alarms (ready count, failed
  delta, disk), `wal_keep_size` buffer, scoped-token rotation
  procedure, and a rehearsed emergency path. **Never delete files
  from `pg_wal` by hand.**
- **Emergency rollback (archiving off):** set `archive_mode=off`,
  restart postgres (downtime window), then clean stale
  `archive_status/*.ready`; PITR continuity is broken from that
  point — re-enabling later requires a **new base backup** before
  PITR is claimable again. Order matters: removing `archive_command`
  while `archive_mode=on` leaves archiving failing and WAL piling up.
- **Image rollback:** after archiving is off, the service can return
  to stock `postgres:16-alpine` (same major, same data directory
  format). Never downgrade major version against an existing datadir.
- **Bad base backup / broken chain:** weekly verify (§3) + quarterly
  drill (§8) are the detection; logical pg_dump copy is the fallback
  (RPO 24h) until the chain is re-established.
- **Key loss:** PITR chain unreadable; logical dumps unaffected.
  Custody + drill-decrypt (§6/§8) are the mitigation.
- **Restore to wrong target time / timeline confusion:** drill on
  throwaway first, `recovery_target_action='promote'` only after
  sentinel verification plan is set; production cutover Boss-approved.

## 11. Shared files the implementation packet must change (NOT edited here)

Per change-completeness, in one packet, staging first:

1. `docker-compose.yml` — postgres service: custom image, appended
   `-c` settings (§2), WAL-G env companions (§6); scheduler service or
   job for base backup + retention + weekly verify (new service =
   topology change, docs updated same packet).
2. `.env.example` — every new companion, empty/OFF defaults, comments
   naming custody (no values).
3. `portainer/portainer-stack.json` — same companions + labels.
4. `monitoring/alert-rules.yml` — §7 rules into `ecomate-data` group;
   `monitoring/docker-compose.monitoring.yml` — exporter custom
   queries if `pg_stat_archiver` metrics are not already exposed.
5. `docs/dr-runbook.md` — RPO/RTO section rewritten only **after** a
   passing drill (targets become measured), drill table row, PITR
   restore procedure; runbook 06 PITR-deferred note updated.
6. CI — custom postgres image build (pinned WAL-G version + checksum,
   postgres 16-alpine base pin, rebuild cadence for base-image CVEs).
7. App code: **none required.** No `PITR_ENABLED` app flag is invented
   here; the compose command + env are the switch. (Tenant-backup
   closures are a separate logical-backup path, untouched.)

## 12. Boss decisions needed (with recommendation)

1. **Tool/image:** WAL-G custom postgres image (A) vs sidecar shipper
   (C, no custom image, weaker RPO proof). *Recommend A.*
2. **PITR window:** 7 days (7 full bases) vs 14. *Recommend 7* —
   longer history already in logical retention; revisit on measured
   storage cost.
3. **Base cadence/window:** daily 03:30 Dhaka, full-only first.
   *Recommend yes;* delta only after drill + cost evidence.
4. **R2 bucket/token:** new per-env bucket + prefix-scoped token,
   separate from `BACKUP_R2_*`. *Recommend yes* (needs Boss/Cloudflare
   account action to create bucket + token).
5. **Encryption key custody:** new libsodium key, Portainer secret +
   password-manager offline copy. *Recommend yes;* Boss holds offline
   copy.
6. **Scheduler home:** host cron vs Swarm job vs in-app scheduler for
   base backup/retention/verify. *Recommend Swarm job in-stack*
   (visible in Portainer, travels with the stack).
7. **Staging restart window** for `archive_mode=on` (brief DB
   downtime), then 7-day staging soak + drill before any production
   window is requested. *Recommend staging first, production only on
   drill pass + separate Boss go (DEC-30 PONR input).*
8. **Cost cap:** accept R2 overage beyond free tier at measured size
   (scenarios §9: ≤~$3/month at 200 GB retained). *Recommend accept
   with monthly usage check in the weekly verify.*
9. **Alarm route:** existing Alertmanager channel receives §7 crits.
   *Recommend yes;* confirm the route actually reaches Boss.

## 13. Enable sequence (implementation packet, after §12)

0. Measure: §9 verify-cluster on staging (identity, sizes, WAL rate).
1. Build/pin custom image in CI; staging stack companions OFF-equivalent
   (image deployed, `archive_mode` still off) → prove no behaviour change.
2. Staging restart with §2 settings; first base backup; force WAL
   switch; archiver age + R2 objects verified.
3. Alarms live on staging; break archiving on purpose (bad token in
   staging only) → warn/crit fire; fix → recovery + new base backup.
4. Restore drill §8 on throwaway → RPO/RTO recorded; dr-runbook updated.
5. 7-day staging soak (daily bases, retention dry-run then confirm,
   weekly verify). Only then request production window + Boss go.
Until step 4 passes, backup proof remains **owed** and blocks
production PONR (DEC-30); staging shadow/soak is not blocked.
