# Korral × Duvo — StoreLink MCP server image.
#
# Build context: REPO ROOT (the directory containing this Dockerfile).
#   docker build -t storelink-mcp .
# All COPY paths are therefore relative to the repo root and reference server/.
#
# Multi-stage: a build stage with dev deps + tsc, then a slim runtime stage
# that carries only production node_modules + compiled dist, runs as non-root.

# ---- build stage ----------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /app

# Install deps against the committed lockfile (reproducible, includes dev deps
# so tsc is available). package.json + lockfile first → cached unless deps change.
COPY server/package.json server/package-lock.json ./
RUN npm ci

# Compile TypeScript → dist/ (tsconfig outDir).
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build

# Drop dev dependencies so the next stage copies a production-only tree.
RUN npm prune --omit=dev

# ---- runtime stage --------------------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# node:22-slim ships a non-root `node` user (uid 1000). Use it — never root.
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node --from=build /app/package.json ./package.json

USER node

# stdio MCP server: speaks the protocol over STDOUT, logs to STDERR.
CMD ["node", "dist/index.js"]
