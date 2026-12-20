# Phase 3 migration runner — one-off container for the Phase 2 central-auth
# data-migration scripts (01 -> 02 -> 03). Follows the apps/auth-service
# Dockerfile shape: node:24.22.1-alpine multi-stage, `npm install` with cache
# mount (repo convention, NOT `npm ci`), workspace install from the repo
# root, non-root runtime user.
#
# LAYOUT DECISION — scripts stay in place (see README.md): the Phase 2
# scripts live at apps/auth-service/scripts/ and are COPIED there unchanged,
# so their relative imports resolve exactly as in the Phase 2 rehearsal.
# Chunk G: the scripts run on pg-delegate clients (scripts/lib/clients.ts
# over `pg` Pools + generated metadata in scripts/lib/) — no Prisma
# clients, schemas, or `prisma generate` anywhere in this image.
#
# This image is NOT a service: no port, no healthcheck. It runs the scripts
# in order and exits (see entrypoint.sh). Build contract (matches
# .github/workflows/build-service-image.yml): context `.`, file
# `apps/migration-runner/Dockerfile`, platforms linux/amd64, no build args.
FROM node:24.22.1-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY apps/migration-runner/package.json apps/migration-runner/package.json
RUN --mount=type=cache,target=/root/.npm npm install
# Flatten workspace-nested modules into the root node_modules. npm nests
# better-auth under apps/migration-runner/node_modules (the lockfile
# records no root copy — verified in package-lock.json and in a
# builder-context repro), but the runner stage carries only the root
# node_modules, so script 02 crashed on staging with
# "Cannot find module 'better-auth/crypto'". Same failure mode + fix as
# apps/auth-service (better-auth, run #48 image) and apps/backend
# (better-auth, preventive). Placed after the npm install so nothing
# re-nests afterwards. The builder context has no other app workspace,
# so flattening cannot conflict.
RUN if [ -d apps/migration-runner/node_modules ]; then cp -r apps/migration-runner/node_modules/. node_modules/; fi

# Phase 2 scripts, in place (unchanged). Their only external imports are
# better-auth/crypto, pg and tsx (plus bcryptjs in the rehearsal-fixture
# script, which the entrypoint does not run — pre-existing, see README).
COPY apps/auth-service/scripts apps/auth-service/scripts

FROM node:24.22.1-alpine AS runner
WORKDIR /app
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nestjs
# Whole node_modules: carries tsx, better-auth and pg.
COPY --from=builder /app/node_modules ./node_modules
# Phase 2 scripts (unchanged), in place.
COPY --from=builder /app/apps/auth-service/scripts ./apps/auth-service/scripts
COPY apps/migration-runner/entrypoint.sh ./apps/migration-runner/entrypoint.sh
COPY apps/migration-runner/package.json ./apps/migration-runner/package.json
RUN mkdir -p /app/out && chown nestjs:nodejs /app/out && \
    chmod +x /app/apps/migration-runner/entrypoint.sh
# Runtime-presence gate: a green build must mean a runnable image. Import
# every external package the 01 -> 03 scripts import (see
# apps/auth-service/scripts/ + lib/) from the runner layout
# (/app/node_modules only — resolution from the scripts' cwd
# /app/apps/auth-service walks up to the same directory). If any is
# missing — e.g. a dep npm nests under a workspace instead of hoisting
# to the root — the build FAILS here, before the image is pushed. This is
# the check that would have caught the script-02 better-auth/crypto
# failure (staging, deploy resume #2) at build time instead of on staging.
RUN node --input-type=module -e "for (const m of ['better-auth', 'better-auth/crypto', 'pg', 'tsx']) { await import(m); console.log('runtime dep ok:', m); }"
USER nestjs
ENV NODE_ENV=production
WORKDIR /app/apps/auth-service
ENTRYPOINT ["/app/apps/migration-runner/entrypoint.sh"]
CMD []
