# EcoMate Shopify app server — dependency-free Node, no build step.
# Build context: apps/shopify-app
#   docker build -t ecomate-shopify-app apps/shopify-app
# Registry file must live on a persistent volume (SHOP_REGISTRY_FILE),
# never in the image layer.
FROM node:24-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY package.json ./
COPY app ./app
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/cod/districts >/dev/null || exit 1
CMD ["node", "app/server.mjs"]
