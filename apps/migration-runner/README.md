# migration-runner

One-off container that runs the Phase 2 central-auth data-migration scripts
`01-migrate-tenant-users` → `02-migrate-operators` → `03-link-back`, in
order, and exits. It is **not a service**: no port, no healthcheck, no
long-running process.

## Why this image exists

The Phase 3 deploy stopped at Step 2 because no container on staging has
the monorepo layout the scripts need. This image is that shell: the
Phase 2 scripts plus their runtime deps, built from the repo root like
every other service image. Since Prisma-removal chunk F/G the scripts
run on pg-delegate clients (`scripts/lib/clients.ts` over `pg` Pools
with generated model metadata in `scripts/lib/`) — no Prisma clients,
schemas, or `prisma generate` in this image.

## Layout decision — scripts stay in place

The scripts live at `apps/auth-service/scripts/` and are copied into the
image **at that same path, unchanged**, preserving their documented
invocation (`npx tsx scripts/01-...ts` from `apps/auth-service`)
verbatim.

## What is in the image

- `apps/auth-service/scripts/` — the Phase 2 scripts, unchanged (including
  `04-migrate-presets.ts`, which the entrypoint deliberately does **not**
  run: it is not part of the 01 → 03 live run).
- Runtime deps only: `better-auth` (script 02 imports
  `better-auth/crypto`), `pg`, `tsx` (runs the `.ts` scripts), `dotenv`.
  Known gap (pre-existing): `seed-rehearsal-fixtures.ts` imports
  `bcryptjs`, which is not a dependency of this image; the entrypoint
  never runs it.
- No schemas, migrations, or app source.

## Build

From the repo root (same contract as every service image — context `.`,
file `apps/migration-runner/Dockerfile`, `linux/amd64`):

```sh
docker build -f apps/migration-runner/Dockerfile -t ecomate-saas-migration-runner .
```

Or via the reusable CI workflow (`.github/workflows/build-service-image.yml`)
with `service: migration-runner` — note the dispatch form in `ci.yml` has
no `migration-runner` toggle yet; that wiring is a follow-up for the
coordinator, not part of this app.

## Run

Prerequisite (Phase 3 Step 4, before this image): `ecomate_auth` must exist
with its tables (auth-service migrations applied against `AUTH_DB_URL`,
e.g. `node packages/db-migrate/migrate.mjs up --app auth-service
--dir apps/auth-service/prisma/migrations`) — the scripts connect to an
empty database otherwise and fail.

Dry-run first (the default — nothing is written):

```sh
docker run --rm \
  -e TENANT_DATABASE_URL='postgresql://...' \
  -e PLATFORM_DATABASE_URL='postgresql://...' \
  -e AUTH_DB_URL='postgresql://...' \
  -v migration-reports:/app/out \
  ecomate-saas-migration-runner
```

Then the live run (same command plus `--apply`):

```sh
docker run --rm \
  -e TENANT_DATABASE_URL='postgresql://...' \
  -e PLATFORM_DATABASE_URL='postgresql://...' \
  -e AUTH_DB_URL='postgresql://...' \
  -e APP_ENCRYPTION_KEY='<64-hex>' \
  -e BETTER_AUTH_SECRET='...' \
  -v migration-reports:/app/out \
  ecomate-saas-migration-runner --apply
```

Environment variables:

| Variable | Required | Notes |
|---|---|---|
| `TENANT_DATABASE_URL` | yes | Tenant DB (source reads; script 03 writes link-back ids here) |
| `PLATFORM_DATABASE_URL` | yes | Platform DB (source reads) |
| `AUTH_DB_URL` | yes | Central `ecomate_auth` (target; must already be migrated) |
| `APP_ENCRYPTION_KEY` | no* | 64-hex AES key for platform `enc:v1:` TOTP secrets (script 02). Without it, operators migrate without TOTP rows (`totp_fallback_reenrol`). |
| `BETTER_AUTH_SECRET` | no* | Key for `better-auth/crypto` `symmetricEncrypt` of migrated TOTP secrets (script 02). Same fallback as above. |
| `AUTH_ORG_LIMIT` | no | Org limit, default 5, clamped [1, 1000] |
| `AUTH_SERVICE_URL` + `INTERNAL_SERVICE_SECRET` | no | Script 02 role-sync via the auth service; without them it writes the same two fields directly (`role_sync_method: direct`). |
| `MIGRATION_OUT_DIR` | no | Report directory inside the container (default `/app/out`) |

The entrypoint also accepts `--out <dir>` to override the report directory
and `--dry-run` to force dry-run mode.

## Output

Each script writes `<base>.json` + `<base>.summary.txt` into the out dir
(`tenant-users`, `operators`, `link-back`); the entrypoint prints each
`.summary.txt` to stdout as the run proceeds. Script 01 also writes
`migration-mapping.json` into the out dir, but **only on `--apply`**.
The container exits `0` only if all three scripts succeed; it stops at the
first failure and exits non-zero (later scripts are not run).

## What this image does NOT do

- No schema migrations — Step 4 applies those (separately) before this.
- No script 04 (presets) — separate step, not part of the 01 → 03 run.
- No writes except: script 01/02 write only to `ecomate_auth`; script 03
  is the only source mutation (link-back ids into the tenant DBs).
