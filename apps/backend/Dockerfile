# Rust analytics compute core (apps/analytics-compute) -> Node-API addon.
# Built in a musl Rust stage because the runner is node:*-alpine (musl):
# a glibc .node would fail to load there and silently drop P&L to the JS
# fallback. The crate is a cdylib (napi-rs v3); cargo's shared library IS
# the .node file (the @napi-rs/cli is only npm packaging/loader tooling,
# which this single-platform internal artifact does not use — the TS
# adapter require()s the .node directly). --locked: Cargo.lock is the
# pinned dependency set. Cache mounts keep the registry + target warm on
# the self-hosted runner; the artifact is copied out in the same RUN
# because cache-mount contents do not land in the image layer.
# NOTE: buildx targets linux/amd64, so on the arm64 self-hosted runner
# this stage runs emulated — first build is slow, cache mounts make
# repeats incremental. A build failure here FAILS the image build
# (loud, pre-deploy) rather than shipping a silently JS-only backend;
# the runtime JS fallback still covers a load failure in production.
FROM rust:1.100.1-alpine AS analytics-native
WORKDIR /src
RUN apk add --no-cache musl-dev
COPY apps/analytics-compute/Cargo.toml apps/analytics-compute/Cargo.lock apps/analytics-compute/build.rs ./
COPY apps/analytics-compute/src ./src
# -crt-static is REQUIRED on musl: x86_64-unknown-linux-musl defaults to
# crt-static, and cargo silently DROPS the cdylib crate type under
# crt-static ("dropping unsupported crate type cdylib"), so no .so is
# produced (Build #223 failure). napi-rs musl builds use this flag; the
# resulting .node dynamically links musl libc, which the alpine runner
# provides. Any future Rust .node stage (courier/media) needs it too.
# Distinct cargo-registry cache id per Rust stage: BuildKit runs the
# four stages in parallel and a shared registry cache (default id =
# target) races on crate unpack ("File exists", Build #231).
RUN --mount=type=cache,id=cargo-registry-analytics,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    RUSTFLAGS="-C target-feature=-crt-static" \
    cargo build --release --locked --features napi && \
    cp target/release/libanalytics_compute.so /analytics-compute.node && \
    ls -lh /analytics-compute.node

# Rust courier settlement parser (apps/courier-settlement-parse) -> .node.
# Same musl pattern as analytics-native above, including the REQUIRED
# -crt-static flag (without it cargo drops the cdylib on musl). Baked
# into the runner so COURIER_PARSE_RUST can flip without a rebuild;
# the flag itself is NOT set in the image (Boss flips it) and the
# Node parser stays authoritative until then. Own WORKDIR + target
# cache so the four Rust stages never share a target dir.
FROM rust:1.100.1-alpine AS courier-native
WORKDIR /src-courier
RUN apk add --no-cache musl-dev
COPY apps/courier-settlement-parse/Cargo.toml apps/courier-settlement-parse/Cargo.lock apps/courier-settlement-parse/build.rs ./
COPY apps/courier-settlement-parse/src ./src
RUN --mount=type=cache,id=cargo-registry-courier,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src-courier/target \
    RUSTFLAGS="-C target-feature=-crt-static" \
    cargo build --release --locked --features napi && \
    cp target/release/libcourier_settlement_parse.so /courier-settlement-parse.node && \
    ls -lh /courier-settlement-parse.node

# Rust media compute core (apps/media-compute) -> .node. Same musl
# pattern as analytics-native above, including -crt-static. Baked
# into the runner so MEDIA_COMPUTE_RUST can flip without a rebuild;
# the flag itself is NOT set in the image (Boss flips it) and the JS
# media compute stays authoritative until then.
FROM rust:1.100.1-alpine AS media-native
WORKDIR /src-media
RUN apk add --no-cache musl-dev
COPY apps/media-compute/Cargo.toml apps/media-compute/Cargo.lock apps/media-compute/build.rs ./
COPY apps/media-compute/src ./src
RUN --mount=type=cache,id=cargo-registry-media,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src-media/target \
    RUSTFLAGS="-C target-feature=-crt-static" \
    cargo build --release --locked --features napi && \
    cp target/release/libmedia_compute.so /media-compute.node && \
    ls -lh /media-compute.node

# Rust file compute core (apps/file-compute) -> .node. Same musl
# pattern as analytics-native above, including -crt-static and a
# distinct cargo-registry cache id (Build #231 race). Baked into
# the runner so FILE_COMPUTE_RUST can flip without a rebuild; the
# flag itself is NOT set in the image (Boss flips it) and the JS
# PapaParse import parse / feed XML render stay authoritative
# until then.
FROM rust:1.100.1-alpine AS file-native
WORKDIR /src-file
RUN apk add --no-cache musl-dev
COPY apps/file-compute/Cargo.toml apps/file-compute/Cargo.lock apps/file-compute/build.rs ./
COPY apps/file-compute/src ./src
RUN --mount=type=cache,id=cargo-registry-file,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src-file/target \
    RUSTFLAGS="-C target-feature=-crt-static" \
    cargo build --release --locked --features napi && \
    cp target/release/libfile_compute.so /file-compute.node && \
    ls -lh /file-compute.node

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
# ffmpeg: inbox voice transcode (voice-transcode.ts). Chrome records
# WebM/Opus only and Messenger/Instagram/WhatsApp reject WebM, so the
# upload path transcodes voice to M4A/AAC server-side. Alpine's ffmpeg
# package includes ffprobe and the native AAC encoder.
RUN apk add --no-cache unzip postgresql-client ffmpeg && \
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
RUN node --input-type=module -e "for (const m of ['better-auth', 'better-auth/adapters/prisma', 'better-auth/crypto', 'better-auth/node', 'better-auth/plugins', '@aws-sdk/client-s3', '@aws-sdk/lib-storage', '@bull-board/api', '@bull-board/api/bullMQAdapter', '@bull-board/fastify', '@ecomate/feature-flags', '@ecomate/shared-types', '@fastify/compress', '@fastify/cookie', '@fastify/helmet', '@fastify/multipart', '@fastify/static', '@nestjs/bullmq', '@nestjs/common', '@nestjs/config', '@nestjs/core', '@nestjs/jwt', '@nestjs/mapped-types', '@nestjs/passport', '@nestjs/platform-fastify', '@nestjs/platform-socket.io', '@nestjs/websockets', '@socket.io/redis-adapter', '@socket.io/redis-emitter', '@prisma/adapter-pg', '@prisma/client', '@sentry/node', 'bcryptjs', 'bullmq', 'class-transformer', 'class-validator', 'cron-parser', 'dotenv', 'dotenv/config', 'exceljs-hardened', 'fastify', 'ioredis', 'ipaddr.js', 'ms', 'nestjs-pino', 'nodemailer', 'papaparse', 'passport-jwt', 'pg', 'prisma/config', 'prom-client', 'reflect-metadata', 'rxjs', 'sharp', 'socket.io', 'tar', 'uuid']) { await import(m); console.log('runtime dep ok:', m); }"
# Rust P&L compute addon (see analytics-native stage). The adapter loads
# it via ANALYTICS_COMPUTE_NATIVE_PATH first, then its relative
# candidates; on any load failure it logs once and serves the JS
# computePnl fallback — correct P&L either way, Rust is the optimisation.
COPY --from=analytics-native /analytics-compute.node /app/analytics-compute/analytics-compute.node
ENV ANALYTICS_COMPUTE_NATIVE_PATH=/app/analytics-compute/analytics-compute.node
# Native-load gate: a green build must mean the .node actually loads and
# computes in THIS runner image (musl, this Node). Require it and run a
# one-order P&L through both entry points; any failure fails the build
# here instead of degrading silently on staging.
RUN node -e "const m=require('/app/analytics-compute/analytics-compute.node'); const input=JSON.stringify({range:['2026-09-01T00:00:00.000Z','2026-09-30T17:59:59.999Z'],orders:[{id:'o1',total:'1000',subtotal:'1000',shippingCharge:'80',discount:'0',discountType:'flat',status:'Delivered',timeline:[{status:'Delivered',timestamp:'2026-09-10T04:00:00.000Z'}],dispatchDeliveredAt:null,createdAt:null,paymentOptionType:'FULL_PAYMENT',shippingCost:null,shippingCostSource:null,items:[{productId:'p1',variantId:null,price:'500',quantity:'2',costSnapshot:'60',costType:'actual',isManual:false,manualName:null,addonAmount:'0',addonCostAmount:'0'}],payments:[],refunds:[],receivedReturns:[],codCollection:null}],bookedOrders:[],cashPayments:[],consumptions:[],expenses:[]}); const r=JSON.parse(m.computePnlSync(input)); if(r.grossSales.amount!=='1000'&&r.grossSales.amount!==1000&&Number(r.grossSales.amount)!==1000) throw new Error('native grossSales mismatch: '+JSON.stringify(r.grossSales)); m.computePnlAsync(input).then(out=>{const a=JSON.parse(out); if(Number(a.netSales.amount)!==1000) throw new Error('native async netSales mismatch'); console.log('analytics-compute native ok: grossSales',r.grossSales.amount,'netSales',a.netSales.amount);}).catch(e=>{console.error(e);process.exit(1)});"
# Rust courier parser + media/file compute addons (see courier-native /
# media-native / file-native stages). Adapters load via the
# *_NATIVE_PATH env first; COURIER_PARSE_RUST / MEDIA_COMPUTE_RUST /
# FILE_COMPUTE_RUST are deliberately NOT set
# here — flags stay OFF until Boss flips them, JS/Node fallback is
# authoritative until then. Load gates below still prove each .node
# loads and executes in THIS runner image, so a later flag flip
# cannot discover a broken (e.g. glibc-on-musl) artifact in prod.
COPY --from=courier-native /courier-settlement-parse.node /app/courier-settlement-parse/courier-settlement-parse.node
ENV COURIER_PARSE_NATIVE_PATH=/app/courier-settlement-parse/courier-settlement-parse.node
RUN node -e "const m=require('/app/courier-settlement-parse/courier-settlement-parse.node'); if(typeof m.parseInvoiceAsync!=='function'||typeof m.parseInvoiceSync!=='function') throw new Error('courier-parse exports missing'); let threw=false; try{m.parseInvoiceSync(Buffer.from('not an invoice'),JSON.stringify({filename:'gate.txt',mimeType:'text/plain',tzOffsetMinutes:0}));}catch(e){threw=true;} if(!threw) throw new Error('courier-parse gate: garbage input must reject'); console.log('courier-settlement-parse native ok: exports present, garbage rejected');"
COPY --from=media-native /media-compute.node /app/media-compute/media-compute.node
ENV MEDIA_COMPUTE_NATIVE_PATH=/app/media-compute/media-compute.node
RUN node -e "const m=require('/app/media-compute/media-compute.node'); const r=JSON.parse(m.fingerprintBatchSync([Buffer.from([255,216,255,224,0,16])],['image/jpeg'])); if(!r[0].magicValid||r[0].size!==6||typeof r[0].sha256!=='string'||r[0].sha256.length!==64) throw new Error('media-compute fingerprint mismatch: '+JSON.stringify(r)); m.classifyManifestsAsync([null]).then(out=>{const c=JSON.parse(out); if(c[0].hasUsableDerivative!==false) throw new Error('media-compute classify mismatch'); console.log('media-compute native ok: fingerprint',r[0].sha256.slice(0,12),'classify ok');}).catch(e=>{console.error(e);process.exit(1)});"
COPY --from=file-native /file-compute.node /app/file-compute/file-compute.node
ENV FILE_COMPUTE_NATIVE_PATH=/app/file-compute/file-compute.node
RUN node -e "const m=require('/app/file-compute/file-compute.node'); for(const f of ['parseCsvStartAsync','parseCsvChunkAsync','parseCsvRelease','renderFeedBatchAsync','parseCsvSync','renderFeedBatchSync']) if(typeof m[f]!=='function') throw new Error('file-compute export missing: '+f); const csv=Buffer.from('ID,SKU\n1,A\n2,B\n'); const r=JSON.parse(m.parseCsvSync(csv)); if(r.delimiter!==','||r.fields[1]!=='SKU'||r.data.length!==2||r.data[0].SKU!=='A'||r.data[1].ID!=='2') throw new Error('file-compute csv mismatch: '+JSON.stringify(r)); const feed=JSON.stringify({descriptions:['<p>Desc & more</p>'],items:[{id:'SKU-1',titleRaw:'Widget',descIdx:0,link:'https://shop.example/p',imageLink:'https://cdn.example/1.jpg',additionalImageLinks:[],availability:'in stock',price:'1200',salePrice:null,googleProductCategory:null,productType:null,brand:'Acme',color:null,size:null,gender:null,material:null,pattern:null,customLabels:[],itemGroupId:null}]}); const xml=m.renderFeedBatchSync(feed); if(!xml.includes('<g:id>SKU-1</g:id>')||!xml.includes('Desc &amp; more')||!xml.includes('<g:price>1200 BDT</g:price>')) throw new Error('file-compute feed mismatch: '+xml); m.parseCsvStartAsync(csv).then(async out=>{const meta=JSON.parse(out); if(meta.totalRows!==2||meta.fields[0]!=='ID') throw new Error('file-compute async meta mismatch: '+out); const rows=JSON.parse(await m.parseCsvChunkAsync(meta.handle,0,2000)); if(rows.length!==2||rows[1].SKU!=='B') throw new Error('file-compute async rows mismatch'); if(m.parseCsvRelease(meta.handle)!==true) throw new Error('file-compute release mismatch'); const axml=await m.renderFeedBatchAsync(feed); if(!axml.includes('<g:id>SKU-1</g:id>')) throw new Error('file-compute async feed mismatch'); console.log('file-compute native ok: csv 2 rows, feed item ok');}).catch(e=>{console.error(e);process.exit(1)});"
# Voice-transcode gate: a green build must mean ffmpeg + ffprobe run
# in THIS runner image with the native AAC encoder the inbox upload
# path depends on — otherwise Chrome voice replies would fail clear
# at runtime instead of the build failing here, pre-deploy.
RUN ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' aac ' && \
    ffprobe -version >/dev/null && \
    ffmpeg -nostdin -hide_banner -loglevel error -f lavfi -i sine=frequency=440:duration=1 -ac 1 -c:a aac -b:a 32k -f mp4 -y /tmp/voice-gate.m4a && \
    test -s /tmp/voice-gate.m4a && rm /tmp/voice-gate.m4a && \
    echo 'ffmpeg voice-transcode gate ok'
# db-migrate SQL migration runner (Prisma removal STEP 3): startup.sh runs
# `node db-migrate/migrate.mjs up` when ECOMATE_MIGRATE_RUNNER=db-migrate.
# It resolves `pg` from /app/node_modules. Syntax gate so a broken runner
# fails the image build, not the boot.
COPY packages/db-migrate ./db-migrate
RUN node --check db-migrate/migrate.mjs && echo 'db-migrate runner ok'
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
