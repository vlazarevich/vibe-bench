# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Vibe bench dashboard. Build: docker build -t vibe-bench .   Run: see deploy/docker/compose.yml.
# Keep the version equal to .node-version; tests/toolchain.test.ts checks it. docs/releases.md explains digests.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS node

FROM node AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY . .
# The build context has no Git history, so the caller names the commit that /api/version reports.
ARG VIBE_COMMIT=
RUN VIBE_COMMIT="$VIBE_COMMIT" pnpm build

# Production dependencies only, in a flat layout without pnpm symlinks.
FROM node AS dependencies
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --prod --frozen-lockfile --config.node-linker=hoisted

FROM node
LABEL org.opencontainers.image.title="Vibe bench dashboard"
ENV NODE_ENV=production \
    VIBE_HOST=0.0.0.0 \
    VIBE_PORT=8080 \
    VIBE_LOCAL_ROOT=/data
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /src/package.json ./
COPY --from=build /src/dist/server ./dist/server
COPY --from=build /src/dist/web ./dist/web
# Embedded PostgreSQL refuses to run as root; /data holds its state when DATABASE_URL is unset.
RUN mkdir /data && chown node:node /data
USER node
# Mount a volume at /data for embedded state. Stop with a grace period of at least 60 seconds
# (docker run --init --stop-timeout 60) so PostgreSQL shuts down cleanly.
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.VIBE_PORT}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/server/serve.mjs"]
