# Auth Drizzle: service-table wiring + scripts census (packet 33 batch D)

Date: 2026-12-17. Flag OFF everywhere; nothing here authorizes a flip.
Companions already landed (packet 27/32): `AUTH_DRIZZLE_DATABASE_ENABLED`,
`AUTH_DRIZZLE_POOL_MAX`, `AUTH_DRIZZLE_CLOSURES`,
`AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER`,
`AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF`,
`AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF`,
`AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT` exist in root + auth-service
`.env.example`, `docker-compose.yml` (auth-service env, empty = OFF) and
`portainer/portainer-stack.json`. **No new companion is proposed by this
batch** — wiring reuses those keys exactly.

## Service-table closures: wired, OFF = exact Prisma

All 14 former live delegate sites route through
`src/database/service-tables.ts`:

| Closure | Sites | Callers |
|---|---|---|
| `auth.social-handoff` | 6 (create, deleteMany, updateMany×2, findUnique×2) | `social-handoff.ts` mint/sweeper/consume/app-exchange |
| `auth.impersonation-handoff` | 3+1 (deleteMany, updateMany, findUnique, create) | `impersonation-handoff.ts` sweeper/consume, `impersonation-issue.ts` |
| `auth.login-lockout` | 4 (findUnique×2, upsert, deleteMany) | `lockout.ts` via `server.ts` |

`src/auth.ts` reads flags **once per process**, freezes them via
`snapshotAuthDrizzleEnv`, and threads one `ServiceTableDeps` through
`auth-options.ts` (both handoff plugins), `server.ts` (lockout + issue)
and `index.ts` (sweepers). OAuth-refresher rebuilds reuse the snapshot.

- All OFF (default): `authDb = null`, snapshot env `{}`, closures issue
  the exact Prisma delegate calls the sites issued before wiring,
  **0 new connections** (no pool object is created).
- One closure ON: lazy `AuthDrizzleDb` facade constructed, pool still
  uncreated until first query; other closures stay on Prisma, so each
  flips/rolls back alone (env change + restart).
- Flag ON but deps missing (direct caller): throws, never silent Prisma.
- Claim semantics unchanged: conditional update, replay/expired/unknown
  = count 0. Drizzle path folds claim+read into `UPDATE..RETURNING`.
- Time contract: `TIMESTAMP(3)` wall-UTC, session `TimeZone=UTC`, raw
  OID 1114 parsed as UTC, explicit JS Dates only, raw `now()` banned.

Remaining direct Prisma delegates in top-level `src/`: **62** (was 76;
census pin in `tests/auth-drizzle-prep.test.ts`), 0 service-owned.

## Session-preservation harness (prep) + staging proof owed

`tests/auth-session-preservation.test.ts` (gated `AUTH_DRIZZLE_GOLDEN=1`,
embedded PG + live migration DDL, both TZ): sign up under Prisma →
same cookie/token/expiry resolves under Drizzle → sign in under
Drizzle → same cookie resolves after rollback to Prisma → row-level
token/expiry unchanged → handoff minted Prisma claims Drizzle and
vice versa, replay rejected.

Staging proof still owed before any production flip (DEC-4/DEC-18,
DEC-27 soak), in order, one closure at a time:

1. Baseline on staging with flags OFF: sign in (password + OTP +
   social handoff + impersonation consume), keep cookies; record
   session row token/expiry + `auth.database.adapter` log line.
2. Set master + ONE closure `true` in staging env, restart auth only.
   Verify log closures, pool connections ≤ `AUTH_DRIZZLE_POOL_MAX`,
   pre-flip cookie still resolves (`/get-session`), expiry unchanged.
3. Exercise that closure's flows end-to-end recipient-side (social
   consume lands session on tenant host; impersonation consume;
   4 failed logins lock, success clears).
4. Roll back (flag empty + restart): same cookies still resolve,
   flows still work on Prisma. Only then repeat for the next closure,
   adapter last.
5. Soak per DEC-27 with pool/lockout/handoff error monitoring before
   production; production flip repeats steps 1–4 in a low-traffic
   window with rollback env prepared.

## Scripts census: 56 delegate sites, retire — do not convert

`apps/auth-service/scripts/` = Phase 2 one-off central-auth migration
tooling. Verified: not in the runner image (Dockerfile copies only
`dist` + `prisma`), not in `package.json` scripts, not imported by
`src/`; only `tests/migration-scripts.test.ts` imports the pure
`scripts/lib` helpers. Scripts `tsconfig` is separate from the build.

Delegate census (56 = 37 read / 19 write), plus 1 `$transaction`,
1 `$executeRawUnsafe` (03-link-back), 3 Prisma client constructors
(`scripts/lib/clients.ts`: tenant `@prisma/client`, platform generated,
auth generated):

| Script | Sites | Split |
|---|---|---|
| `01-migrate-tenant-users.ts` | 24 | platform read 2, tenant read 5, auth read 9 / write 8 |
| `02-migrate-operators.ts` | 12 | platform read 1, auth read 5 / write 6 |
| `03-link-back.ts` | 9 (+tx +raw-unsafe) | platform read 1, auth read 1, tenant read 4, tx write 3 |
| `04-migrate-presets.ts` | 5 | platform read 1, tenant read 1, auth read 2 / write 1 |
| `05-backfill-phone-numbers.ts` | 4 | tenant read 1, auth read 2 / write 1 |
| `05b-phone-conflict-report.ts` | 2 | tenant read 1, auth read 1 (read-only) |
| `05c-merge-phone-conflict-reports.ts` | 0 | pure JSON merge, no DB |
| `seed-rehearsal-fixtures.ts` / `verify-rehearsal.ts` | 0 delegate | rehearsal-only (`_rehearsal` DB guard / HTTP checks) |
| `lib/migration-common.ts`, `phone-conflict.ts`, `phone-merge.ts` | 0 | pure helpers, unit-tested |

By client: auth 36 (20 read / 16 write; user 20, account 6, member 3,
organization 3, organizationRole 2, twoFactor 2), tenant 12 read +
3 tx write, platform 5 read. Note only 36/56 even touch the auth DB;
the rest read tenant/platform DBs whose Drizzle migration is owned by
the backend/platform packets, so converting here would strand the
scripts on three half-migrated clients.

### Recommendation: RETIRE at DEC-26, archive before deletion

1. **Do not convert.** These are idempotent, already-run Phase 2
   migration scripts (dry-run default, `--apply` explicit). Converting
   56 sites across 3 databases buys nothing at runtime (not shipped)
   and risks re-validating password/TOTP/phone migration logic.
2. **Gate before retiring:** Boss confirms no tenant/operator/phone
   backfill re-run is still owed (05/05b/05c are the only plausibly
   re-runnable ones; if a phone backfill is still pending, run it
   before DEC-26 or convert only 05+05b auth sites then).
3. **At DEC-26** (Prisma client deletion): move `scripts/` +
   `tests/migration-scripts.test.ts` to an archive branch/tag (or
   `docs/archive/` in-repo if Boss prefers), delete from the tree in
   the same change that removes the auth Prisma client, and drop
   `scripts/tsconfig.json`. Pure helpers die with them; nothing in
   `src/` depends on them.
4. Until then: leave untouched and gain no new Prisma sites. Note
   they no longer even typecheck in this mirror
   (`tsc -p scripts/tsconfig.json` fails: tenant client lost
   `betterAuthUser`/`betterAuthAccount`, `UserProfile` shape drifted)
   — re-running any of them first needs repair + rehearsal, which is
   exactly the cost conversion would also pay. Retire stands.

## Packet 36 batch D update (2026-12-18): recount + retire prep

Recount verified unchanged: **56 delegate sites** (01:24, 02:12,
03:9 +1 `$transaction` +1 `$executeRawUnsafe`, 04:5, 05:4, 05b:2;
05c/seed/verify/lib pure or HTTP-only; naive grep 60 minus 3 crypto
`decipher.update` and 1 `cookies.delete`). Retire-at-DEC-26 stands;
no conversion, no new sites. Retire prep checklist for coordinator:
(1) Boss confirms no 05/05b phone backfill re-run owed; (2) archive
`scripts/` + `tests/migration-scripts.test.ts` to tag/branch before
deletion; (3) delete with auth Prisma client + `scripts/tsconfig.json`
in the DEC-26 change; (4) if a re-run is owed, repair first (tenant
client drift noted above) and convert only the auth legs of the
owed script then.

Same batch: last 28 top-level `src/` delegates converted dual-path
flag-OFF — internal create/update whole-ops 17 under
`auth.internal-writes`, org-limits count/provision 11 under new
closure `auth.org-limits` (env companion
`AUTH_DRIZZLE_CLOSURE_AUTH_ORG_LIMITS` owed in compose/.env.example/
portainer by coordinator; list-form `AUTH_DRIZZLE_CLOSURES` works
without it). Census pin now 0 top-level delegates; Prisma legs live
only in `src/database/*` closures, the adapter seam, and the
`/health` OFF leg (adapter ON probes the Drizzle pool).
