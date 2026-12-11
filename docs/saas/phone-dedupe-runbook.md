# Phone dedupe + central backfill — runbook

Boss decision (2026-12-09): do what's best, don't hang; real apply on
staging allowed. This runbook is the execution package. Script:
`apps/backend/prisma/scripts/phone-dedupe-apply.cjs` (pg-only, carried
in the tenant-api image at `/app/prisma/scripts/`; before that image
deploys, paste the file into the tenant-api console — see package).

## Why not scripts 05/05b/05c

Audit of the landed 05c48dc tooling (05 backfill, 05b conflict report,
05c cross-tenant merge): the classifier/merge logic is sound, but the
scripts cannot run the real apply safely or at all from a console:

- No `app.tenant_id` is ever set. The tenant DB is ONE shared DB with
  FORCE RLS. As `ecomate_app` (tenant-api's `TENANT_DATABASE_URL`) they
  read **zero** profiles — 05b warns, 05 `--apply` would report a clean
  0. As the owner (`DATABASE_URL`) they read **every** tenant under one
  operator label, bypassing RLS. Owner DSN cross-tenant is forbidden.
- They are in no runner image (auth runner = `dist/` only; tenant-api
  carries `apps/backend/prisma/`), their platform+auth Prisma clients
  don't exist in tenant-api, and tenant-api names the auth DSN
  `AUTH_DATABASE_URL`, not the `AUTH_DB_URL` they require.
- 05's dry-run over-counts (central-holder conflicts only surface as
  P2002 mid-apply; same-user second numbers count as migrated), and
  neither 05 nor 05b rewrites a non-canonical central number
  (`017…`), which phone-OTP exact-string lookup will never match.

The new script keeps the 05b/05c decision classes and adds the missing
execution safety. 05/05b/05c remain as historical/report tooling; do
not run 05 `--apply`.

## Safety model

- Tenant scopes = platform `"Tenant"` rows (excluding DELETED/
  CANCELLED) ∪ auth `organization` ids (= tenant UUIDs). Per tenant:
  pool with `-c app.tenant_id=<uuid>`, READ ONLY transaction, role
  asserted `ecomate_app` + non-superuser + non-BYPASSRLS, context
  asserted, every row's `tenant_id` asserted in-scope. Any failure
  aborts before writes. Zero scopes/profiles aborts (RLS silent-zero
  guard; `--allow-empty` only if genuinely empty).
- Tenant DB is **never written** — the `tenant_id_guard` trigger
  overwrites `tenant_id` on INSERT/UPDATE and raises without context.
- Writes only to auth `"user"."phoneNumber"/"phoneNumberVerified"`,
  one transaction, exactly-1-row per planned write or full rollback.
  Only NULLs filled (`verified=false`); same-number non-canonical
  values canonicalized with the verified flag untouched; different
  existing numbers never overwritten.
- Conflict rules (auto-resolved, no per-row approval): per number,
  earliest-createdAt **active** profile wins (then earliest overall,
  tie = profile id). Different-user losers stay NULL
  (`conflict_loser` before apply, `conflict_central` after). Same user
  + second number = `conflict_same_user`, untouched. A
  `user_not_found` shadow claim does not block a real backfill (it is
  annotated `shadowClaimedBy`). Invalid/missing/ambiguous/not-found
  are reported and skipped. Staff `UserProfile` only; customers out
  of scope. Suspended/invited profiles can win only if no active
  profile claims the number/user.
- Reports/snapshot/manifest are PII: `--out` dir mode 0700, files
  0600, console shows counts + masked phones only. Delete the dir
  after Boss sign-off; keep counts.

## Steps (Portainer → tenant-api → Console, cwd /app)

Env is already in the service: `TENANT_DATABASE_URL` (ecomate_app),
`PLATFORM_DATABASE_URL`, `AUTH_DATABASE_URL`. Never substitute
`DATABASE_URL` for the tenant DSN — the script refuses non-
`ecomate_app` tenant users.

```sh
cd /app
ls prisma/scripts/phone-dedupe-apply.cjs   # present after backend deploy; else paste file first
node prisma/scripts/phone-dedupe-apply.cjs --out /tmp/phone-dedupe-run          # 1 dry-run/conflict report
node prisma/scripts/phone-dedupe-apply.cjs --apply --out /tmp/phone-dedupe-run  # 2 apply + auto verify
```

1. **Dry-run**: record tenants/profiles/centralUsers, `[before]`
   counts, byTenant, byStatus, plannedWrites, CONFLICT lines. Stop if
   it aborts (role/RLS/zero guards) — that means DSN/scope is wrong,
   not a clean tenant.
2. **Apply** in the same sitting. It re-collects fresh, snapshots
   central phones (`snapshot-central-phones.before.json`), writes in
   one transaction, saves `applied-manifest.json`, then re-reads
   everything and prints `[after]` counts + `verify-after.json`.
   Expected after: `would_backfill=0`, `already_same` up by the
   backfill count, `already_same_noncanonical=0`, losers now
   `conflict_central`, plannedWrites 0. Non-zero planned writes after
   = concurrent change; inspect before re-applying (re-apply is
   idempotent).
3. **Verify**: counts before/after as above; optionally one
   backfilled user phone-OTP login (flips verified true). Report
   counts to Boss; do not paste report JSON (PII) into chat.
4. **Rollback** (only if needed):
   `node prisma/scripts/phone-dedupe-apply.cjs --rollback /tmp/phone-dedupe-run/applied-manifest.json --out /tmp/phone-dedupe-run`
   Restores exactly the manifest rows whose current value still
   equals what apply wrote (backfills also require verified=false),
   so an OTP-verified number is skipped, never clobbered. Prints
   restored/skipped counts.
5. Delete `/tmp/phone-dedupe-run` after sign-off.

## Tests

`apps/auth-service/tests/phone-dedupe-apply.test.ts` (planner: winner
selection, conflicts, canonicalize, shadow claims, ambiguity,
idempotency) runs in the auth-service CI job. DB flow was exercised
against an in-memory fake `pg` harness (dry-run, apply, verify,
owner-DSN refusal); live staging counts are produced by step 1.
