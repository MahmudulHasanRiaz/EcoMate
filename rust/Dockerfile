# EcoMate Rust backend image (PLAN section 10).
# One image per binary, build-once: same digest staging -> production,
# env-only differences, no baked env/secrets.
#
# TODO before first push: digest-pin the builder + runtime base images
# (docker buildx imagetools inspect) — tags below are placeholders for
# the pin, never ship unpinned.
#
# Build one binary:  docker build --build-arg BIN=tenant-api -t ecomate-tenant-api:rust .
# Binaries: tenant-api | saas-api | auth | worker | downloads-sync | db-migrate | shopify-app

ARG RUST_IMAGE=rust:1.100.1-bookworm
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12:nonroot

FROM ${RUST_IMAGE} AS chef
RUN cargo install cargo-chef --locked
WORKDIR /build

FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
COPY --from=planner /build/recipe.json recipe.json
# Vendored bullmq-official patch target must exist for cook (wave 4).
COPY vendor vendor
# Dependency layer: cached until Cargo.toml/Cargo.lock change.
RUN cargo chef cook --release --recipe-path recipe.json
# Static busybox for compose CMD-SHELL healthchecks inherited from
# the Node stack (wget via /bin/sh); distroless has no shell.
# busybox-static is statically linked (verified: file/ldd), so it
# runs on distroless. Only sh/wget/cat applets are linked.
ARG BIN=tenant-api
RUN apt-get update \
 && apt-get install -y --no-install-recommends busybox-static \
 && if [ "$BIN" = "tenant-api" ]; then apt-get install -y --no-install-recommends ffmpeg; fi \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /build/rootfs/bin \
 && cp /bin/busybox /build/rootfs/bin/busybox \
 && ln -s busybox /build/rootfs/bin/sh \
 && ln -s busybox /build/rootfs/bin/wget \
 && ln -s busybox /build/rootfs/bin/cat \
 && /build/rootfs/bin/busybox --list | grep -qx wget \
 && /build/rootfs/bin/sh -c true
# Voice transcode (webm/ogg/mp3 -> AAC-LC M4A for Instagram/
# Messenger) runs in tenant-api chat upload; distroless shipped
# no ffmpeg, so conversion 501'd. Copy ffmpeg + its library
# closure into the rootfs (tenant-api only, other binaries stay
# slim) and prove it runs with only those libraries.
RUN if [ "$BIN" = "tenant-api" ]; then \
      set -eu; \
      mkdir -p /build/rootfs/usr/bin; \
      cp "$(command -v ffmpeg)" /build/rootfs/usr/bin/ffmpeg; \
      ldd "$(command -v ffmpeg)" | awk '/=> \// {print $3} /^\// {print $1}' | sort -u | \
      while read -r lib; do \
        mkdir -p "/build/rootfs$(dirname "$lib")"; \
        cp -L "$lib" "/build/rootfs$lib"; \
      done; \
      LD_LIBRARY_PATH=/build/rootfs/usr/lib/x86_64-linux-gnu:/build/rootfs/lib/x86_64-linux-gnu \
        /build/rootfs/usr/bin/ffmpeg -hide_banner -version >/dev/null; \
    fi
COPY . .
ENV SQLX_OFFLINE=true
RUN printf '#!/bin/sh\ncase "$*" in *"/api/health"*|*"/health"*) exec /usr/local/bin/app --healthcheck;; *) echo "node shim: only healthcheck supported" >&2; exit 127;; esac\n' > /build/node-shim && chmod +x /build/node-shim
RUN cargo build --release --locked --bin ${BIN} \
 && cp target/release/${BIN} /build/app \
 && mkdir -p /build/appdir/uploads

FROM ${RUNTIME_IMAGE} AS runtime
COPY --from=builder /build/rootfs/ /
# Compose healthcheck shim: Node stack healthcheck runs `node -e fetch(...)`;
# Rust image has no node. This shim only maps that health probe to the
# binary's own --healthcheck; anything else exits 127.
COPY --from=builder /build/node-shim /usr/local/bin/node
COPY --from=builder /build/app /usr/local/bin/app
COPY --from=builder --chown=nonroot:nonroot /build/appdir /app
ENV FFMPEG_PATH=/usr/bin/ffmpeg
USER nonroot
# TODO parity: confirm health path/port per service from Node inventory.
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD ["/usr/local/bin/app", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/app"]
