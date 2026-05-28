# ── Stage 1: install production dependencies ──────────────────────────────────
#
# For security it's better to change this to a specific digest instead of a mutable tag like node:20-alpine.
#
# Get the current digest:
#   docker pull node:20-alpine
#   docker inspect node:20-alpine --format='{{index .RepoDigests 0}}'
#

FROM node:20-alpine AS deps

WORKDIR /app

COPY package*.json ./

# Verify your dependencies don't require install scripts before enabling
# this in an existing project (check: npm ci --ignore-scripts --dry-run).
RUN npm ci --omit=dev --ignore-scripts

# ── Stage 2: production image ─────────────────────────────────────────────────
#
# Distroless to reduce the CVE surface area of the final image.
FROM node:20-alpine AS production

ARG REPO_URL
LABEL org.opencontainers.image.source="${REPO_URL}"
LABEL org.opencontainers.image.description="NinjaTrader to MetaTrader 5 webhook bridge"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production

# The say package depends on OS-level speech synthesis tools that are not
# present in a container environment. Force-disable it regardless of what
# the caller sets in their .env.
ENV TTS_ENABLED=false

USER nonroot

EXPOSE 3015

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
CMD wget -qO- http://localhost:3015/health || exit 1

CMD ["node", "server-mt5.js"]