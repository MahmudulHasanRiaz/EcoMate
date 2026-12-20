# Central auth service — follows apps/backend + apps/platform-api shape:
# node:24.22.1-alpine multi-stage, npm install with cache mount (repo
# convention; the brief's `npm ci` is NOT what the other Dockerfiles use),
# workspace install from the repo root, build in the builder, non-root
# runtime user, wget HEALTHCHECK against /health.
# Prisma removal: no prisma generate, no prisma/ copy, no migrate step
# (Drizzle is the only database path; DDL ownership is coordinator-owned).
FROM node:24.22.1-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY apps/auth-service/package.json apps/auth-service/package.json
RUN --mount=type=cache,target=/root/.npm npm install
# Flatten workspace-nested modules into the root node_modules. npm nests
# better-auth under apps/auth-service/node_modules (the lockfile records no
# root copy — verified in package-lock.json), but the runner carries only
# the root node_modules, so the service crash-looped on staging with
# ERR_MODULE_NOT_FOUND for better-auth (run #48 image, dist/auth.js:13).
# Same failure mode + fix as apps/platform-api (@fastify/helmet, proven
# live). The runner has no other workspaces, so flattening cannot conflict.
RUN if [ -d apps/auth-service/node_modules ]; then cp -r apps/auth-service/node_modules/. node_modules/; fi
COPY apps/auth-service apps/auth-service
WORKDIR /app/apps/auth-service
RUN npm run build

FROM node:24.22.1-alpine AS runner
WORKDIR /app
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nestjs
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/auth-service/dist ./dist
COPY --from=builder /app/apps/auth-service/package.json ./
# Runtime-presence gate: a green build must mean a runnable image. Import
# every external package dist/ needs (see src/ imports) from the runner
# layout (/app/node_modules only). If any is missing — e.g. a dep npm nests
# under a workspace instead of hoisting to the root — the build FAILS here,
# before the image is pushed. This is the check that would have caught the
# better-auth crash-loop (run #48 image) at build time instead of on staging.
# No nodemailer: this service has no SMTP of its own (src/mailer.ts posts to
# the platform auth-mail endpoint); Build #185 failed on that stale entry.
RUN node --input-type=module -e "for (const m of ['better-auth', 'better-auth/api', 'better-auth/crypto', 'better-auth/cookies', 'better-auth/plugins/organization', 'better-auth/plugins/organization/access', 'better-auth/plugins/two-factor', 'better-auth/plugins/email-otp', 'better-auth/plugins/admin', 'better-auth/plugins/admin/access', 'better-auth/plugins/access', 'better-auth/plugins/generic-oauth', 'better-auth/plugins/phone-number', '@better-auth/drizzle-adapter', '@better-auth/core', '@better-auth/core/api', '@better-auth/core/error', '@better-auth/utils', '@better-auth/utils/hmac', 'bcryptjs', 'dotenv/config', 'drizzle-orm', 'drizzle-orm/node-postgres', 'drizzle-orm/pg-core', 'pg']) { await import(m); console.log('runtime dep ok:', m); }"
COPY apps/auth-service/startup.sh ./startup.sh
RUN chmod +x startup.sh
USER root
EXPOSE 4200
ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4200/health || exit 1
CMD ["./startup.sh"]
