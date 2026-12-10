# syntax=docker/dockerfile:1
# realtime-fanout — Go SSE fanout sidecar (DARK: compose replicas
# default 0; see docker-compose.yml realtime-fanout + README.md).
# Build context is the REPO ROOT, like every other service: the shared
# CI (.github/workflows/build-service-image.yml) builds with
# `context: .` and `file: apps/realtime-fanout/Dockerfile`, so every
# COPY path below is root-relative. Local equivalent:
#   docker build -f apps/realtime-fanout/Dockerfile .
# apps/realtime-fanout/Dockerfile.dockerignore keeps the root context
# limited to this app (there is no root .dockerignore).
FROM golang:1.27.4-alpine AS builder
WORKDIR /src
COPY apps/realtime-fanout/go.mod ./
COPY apps/realtime-fanout/*.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/realtime-fanout .

FROM alpine:3.21 AS runner
RUN apk add --no-cache wget ca-certificates && \
    addgroup --system --gid 1001 app && \
    adduser --system --uid 1001 app
WORKDIR /app
COPY --from=builder /out/realtime-fanout ./realtime-fanout
USER app
EXPOSE 4100
ENV PORT=4100
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4100/healthz || exit 1
CMD ["./realtime-fanout"]
