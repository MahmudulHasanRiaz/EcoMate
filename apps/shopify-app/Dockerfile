# EcoMate Shopify app server — dependency-free Node, no build step.
# Build context: repo root (shared build-service-image.yml), e.g.
#   docker build -f apps/shopify-app/Dockerfile -t ecomate-shopify-app .
# Registry file must live on a persistent volume (SHOP_REGISTRY_FILE),
# never in the image layer.
FROM node:24-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY apps/shopify-app/package.json ./
COPY apps/shopify-app/app ./app
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
CMD ["node", "app/server.mjs"]
