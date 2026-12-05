# syntax=docker/dockerfile:1

# The example app as one long-running container.
#
# Build it from the repository root, since the app depends on the workspace
# packages beside it:
#
#   docker build -f examples/next-app/Dockerfile -t erc8426-example .
#
# Nothing the app needs to know is in the image. Every setting, the operator
# key and the link secret included, is read from the environment when a
# request needs it, so one image runs against any chain and any address:
#
#   docker run --env-file app.env -p 3000:3000 erc8426-example
#
# See "Run it on a long-running host" in README.md for the settings.

FROM node:22-bookworm-slim AS build
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

# The store of packages first, from the lockfile alone, so this layer is
# reused until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch

# .dockerignore (repository root) keeps node_modules, build output and every
# .env file out of this copy. The next line is the same promise kept twice:
# no local settings file reaches the build, whatever the builder does with
# the ignore file.
COPY . .
RUN find . -name ".env*" ! -name ".env.example" -not -path "*/node_modules/*" -delete
RUN pnpm install --frozen-lockfile --offline

# The workspace packages, then the app as a self-contained server
# (.next/standalone, see next.config.mjs).
RUN pnpm build
RUN NEXT_OUTPUT=standalone pnpm --filter @erc8426-examples/next-app build


FROM node:22-bookworm-slim AS run
# HOSTNAME: the address the server listens on. A container runtime sets it
# to the container's own name unless it is given, and the server would then
# listen on that one address only.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
WORKDIR /app

# The traced server and exactly the files it needs, then the static files
# (the standalone output leaves those to be copied beside it).
COPY --from=build --chown=node:node /repo/examples/next-app/.next/standalone ./
COPY --from=build --chown=node:node /repo/examples/next-app/.next/static ./examples/next-app/.next/static

# Not root: the user the Node image ships for this.
USER node
EXPOSE 3000

# Liveness only (the process answers). Whether the store answers is /healthz,
# which is for the load balancer: a store that is down is not cured by
# restarting this container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/livez').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# One process, started directly, so it is the one that gets SIGTERM: the
# server stops taking requests, lets the ones in flight end, and exits.
CMD ["node", "examples/next-app/server.js"]
