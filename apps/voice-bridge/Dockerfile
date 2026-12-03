# syntax=docker/dockerfile:1.7
#
# The voice bridge (spec 16, section 6). Runs next to Asterisk in the "pbx"
# Compose project (infra/pbx/docker-compose.yml), not in the suite's root
# compose file. Build context: the repo root.
#
#   docker build -f apps/voice-bridge/Dockerfile .
#
# Modelled on apps/worker/Dockerfile. Differences: Node 22 (the spec's
# runtime); only @ms/shared and @ms/voice-bridge are installed and built;
# ffmpeg in the runtime image (greeting conversion, joining the two recorded
# legs into one stereo file); runs as a non-root user, uid 2001
# (docker-compose adds group 2000 so it can share Asterisk's spool and sound
# folders).

FROM node:22-alpine AS base
RUN apk add --no-cache libc6-compat \
 && corepack enable \
 && corepack prepare pnpm@9.15.9 --activate
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /repo

# ── Build ────────────────────────────────────────────────────────────────────
FROM base AS build
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/voice-bridge apps/voice-bridge
# Only the bridge and what it depends on in the workspace (@ms/shared).
RUN pnpm install --frozen-lockfile --filter "@ms/voice-bridge..."
RUN pnpm --filter @ms/shared build \
 && pnpm --filter @ms/voice-bridge build

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime
RUN apk add --no-cache ffmpeg tini \
 && addgroup -S -g 2001 bridge \
 && adduser -S -D -H -u 2001 -G bridge -s /sbin/nologin bridge \
 && mkdir -p /var/spool/ms-bridge \
 && chown 2001:2001 /var/spool/ms-bridge
# (The bridge creates its own subfolders under /var/spool/ms-bridge. On the
# server that path is a volume whose owner the compose volume-init sets.)
# Code and node_modules stay owned by root: the bridge cannot modify itself.
COPY --from=build /repo /repo
ENV NODE_ENV=production
WORKDIR /repo/apps/voice-bridge
USER 2001:2001
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js"]
