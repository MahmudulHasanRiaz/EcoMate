# syntax=docker/dockerfile:1
# inbox-intake — Go realtime/webhook intake for Unified Inbox.
# Multi-stage, mirroring apps/backend/Dockerfile conventions:
# non-root user, healthcheck, no build tools in the runner.
#
# Build context is the REPO ROOT, like every other service: the shared
# CI (.github/workflows/build-service-image.yml) builds with
# `context: .` and `file: apps/<service>/Dockerfile`, so every COPY
# path below is root-relative. Local equivalent:
#   docker build -f apps/inbox-intake/Dockerfile .
# apps/inbox-intake/Dockerfile.dockerignore keeps the root context
# limited to this app (there is no root .dockerignore).
FROM golang:1.27.4-alpine AS builder
WORKDIR /src
# Toolchain + module cache first for layer reuse.
COPY apps/inbox-intake/go.mod apps/inbox-intake/go.sum ./
RUN go mod download
COPY apps/inbox-intake/cmd cmd
COPY apps/inbox-intake/internal internal
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/inbox-intake ./cmd/inbox-intake

FROM alpine:3.21 AS runner
RUN apk add --no-cache wget ca-certificates && \
    addgroup --system --gid 1001 app && \
    adduser --system --uid 1001 app
WORKDIR /app
COPY --from=builder /out/inbox-intake ./inbox-intake
USER app
EXPOSE 4300
ENV PORT=4300
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4300/api/health || exit 1
CMD ["./inbox-intake"]
