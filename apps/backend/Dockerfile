FROM node:24.22.1-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY packages/ packages/
COPY apps/backend/package.json apps/backend/package.json
RUN --mount=type=cache,target=/root/.npm npm install
# Guarantee sharp's musl prebuilt binaries in the alpine (musl) runtime image.
# The root package.json optionalDependencies already carry every platform's
# binary so a normal install resolves them; this explicit no-save install is a
# belt-and-suspenders guard against a stale npm cache populated on another
# platform. `|| true` — if it ever fails the runtime degrades gracefully
# (resize serves originals) instead of breaking the build.
RUN npm install --package-lock=false --no-save --os=linux --libc=musl --cpu=x64 \
    @img/sharp-linuxmusl-x64@0.35.5 @img/sharp-libvips-linuxmusl-x64@1.3.4 2>/dev/null || true
# Flatten workspace-nested modules into the root node_modules. npm nests
# better-auth under apps/backend/node_modules (the lockfile records no root
# copy — verified in package-lock.json and in a builder-context repro), but
# the runner carries only the root node_modules, so without this the service
# would crash-loop at boot with ERR_MODULE_NOT_FOUND for better-auth
# (dist/src/better-auth/auth.config.js, loaded via BetterAuthModule in
# AppModule). Same failure mode + fix as apps/platform-api (@fastify/helmet,
# proven live) and apps/auth-service (better-auth, run #48 image). Placed
# after the last npm install above so nothing re-nests afterwards. The
# builder context has no other app workspace, so flattening cannot conflict.
RUN if [ -d apps/backend/node_modules ]; then cp -r apps/backend/node_modules/. node_modules/; fi
RUN npx tsc -p packages/shared-types/tsconfig.json && \
    npx tsc -p packages/feature-flags/tsconfig.json
# Dereference workspace symlinks so Docker COPY produces real directories
RUN for pkg in feature-flags shared-types; do \
      target="node_modules/@ecomate/$pkg"; \
      [ -L "$target" ] && rm -rf "$target" && mkdir -p "$target" && \
      cp "packages/$pkg/package.json" "$target/" && \
      cp -r "packages/$pkg/dist" "$target/"; \
    done
COPY apps/backend apps/backend
WORKDIR /app/apps/backend
RUN npx prisma generate
RUN npm run build

# NOTE: no obfuscator stage. JS obfuscation was a single-tenant measure
# (code shipped to clients' servers); in the SaaS model the code never
# leaves our servers, so obfuscation only slowed the build and mangled
# stack traces. Removed 2026-11-17 (Boss decision, post-Phase-8).
FROM node:24.22.1-alpine AS runner
WORKDIR /app
RUN apk add --no-cache unzip postgresql-client && \
    addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nestjs
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/backend/dist ./dist
COPY --from=builder /app/apps/backend/prisma ./prisma
# prisma/seed.ts imports the shared order-transition map from src (single
# source of truth with the runtime gate). tsx transpiles it on demand, so the
# one constants file must exist in the runtime image alongside prisma/.
COPY --from=builder /app/apps/backend/src/orders/order-transitions.ts ./src/orders/order-transitions.ts
COPY --from=builder /app/apps/backend/prisma.config.ts ./
COPY --from=builder /app/apps/backend/package.json ./
COPY --from=builder /app/apps/backend/public ./public
# Runtime-presence gate: a green build must mean a runnable image. Import
# every external package dist/ needs at boot (derived from the built dist
# imports — better-auth + its subpaths first, then the rest) from the runner
# layout (/app/node_modules only). If any is missing — e.g. a dep npm nests
# under a workspace instead of hoisting to the root — the build FAILS here,
# before the image is pushed. This is the check that would have caught the
# better-auth crash-loop at build time instead of on staging.
RUN node --input-type=module -e "for (const m of ['better-auth', 'better-auth/adapters/prisma', 'better-auth/crypto', 'better-auth/node', 'better-auth/plugins', '@aws-sdk/client-s3', '@aws-sdk/lib-storage', '@bull-board/api', '@bull-board/api/bullMQAdapter', '@bull-board/fastify', '@ecomate/feature-flags', '@ecomate/shared-types', '@fastify/compress', '@fastify/cookie', '@fastify/helmet', '@fastify/multipart', '@fastify/static', '@nestjs/bullmq', '@nestjs/common', '@nestjs/config', '@nestjs/core', '@nestjs/jwt', '@nestjs/mapped-types', '@nestjs/passport', '@nestjs/platform-express', '@nestjs/platform-fastify', '@nestjs/platform-socket.io', '@nestjs/websockets', '@socket.io/redis-adapter', '@socket.io/redis-emitter', '@prisma/adapter-pg', '@prisma/client', '@sentry/node', 'bcryptjs', 'bullmq', 'class-transformer', 'class-validator', 'cron-parser', 'dotenv', 'dotenv/config', 'exceljs-hardened', 'fastify', 'ioredis', 'ipaddr.js', 'ms', 'multer', 'nestjs-pino', 'nodemailer', 'papaparse', 'passport-jwt', 'pg', 'prisma/config', 'prom-client', 'reflect-metadata', 'rxjs', 'sharp', 'socket.io', 'tar', 'uuid']) { await import(m); console.log('runtime dep ok:', m); }"
COPY apps/backend/startup.sh ./startup.sh
COPY apps/backend/scripts/resolve-failed-migrations.sh ./resolve-failed-migrations.sh
COPY apps/backend/scripts/reconcile-hr-base.sql ./reconcile-hr-base.sql
COPY apps/backend/scripts/fix-p2039.sql ./fix-p2039.sql
RUN mkdir -p /app/uploads /app/backup-storage/work /app/.cache /app/mobile-builds && \
    chown -R nestjs:nodejs /app/uploads /app/backup-storage /app/.cache /app/mobile-builds && \
    chmod +x startup.sh resolve-failed-migrations.sh && \
    chmod 644 reconcile-hr-base.sql fix-p2039.sql
COPY mobile-builds /app/mobile-builds/
RUN chown -R nestjs:nodejs /app/mobile-builds
USER root
EXPOSE 4000
ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=3s --start-period=600s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4000/api/health || exit 1
CMD ["./startup.sh"]
