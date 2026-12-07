FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS build
WORKDIR /app
COPY . .
RUN pnpm install
RUN pnpm --filter @orbaagent/shared build
RUN pnpm --filter @orbaagent/agent-runtime build
RUN pnpm --filter @orbaagent/model-gateway build
RUN pnpm --filter @orbaagent/orchestrator build
RUN pnpm --filter @orbaagent/web build

FROM base AS runner
# Build provenance: the deployed image self-identifies its exact source
# commit. Pass at build time, e.g.
#   docker build --build-arg ORBA_SOURCE_REVISION=$(git rev-parse HEAD) \
#                --build-arg ORBA_BUILD_CREATED=$(date -u +%Y-%m-%dT%H:%M:%SZ) …
# and read back from a running deployment with
#   docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' <container>
ARG ORBA_SOURCE_REVISION=unknown
ARG ORBA_BUILD_CREATED=unknown
LABEL org.opencontainers.image.revision=$ORBA_SOURCE_REVISION \
      org.opencontainers.image.created=$ORBA_BUILD_CREATED \
      org.opencontainers.image.source="https://github.com/coderxp1/OrbaAgent" \
      org.opencontainers.image.title="Orba web"
RUN apk add --no-cache ffmpeg poppler-utils openssh-client
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build /app/services/agent-runtime/dist ./services/agent-runtime/dist
COPY --from=build /app/services/agent-runtime/package.json ./services/agent-runtime/package.json
COPY --from=build /app/services/model-gateway/dist ./services/model-gateway/dist
COPY --from=build /app/services/model-gateway/package.json ./services/model-gateway/package.json
COPY --from=build /app/services/orchestrator/dist ./services/orchestrator/dist
COPY --from=build /app/services/orchestrator/package.json ./services/orchestrator/package.json
COPY --from=build /app/apps/web/package.json ./apps/web/package.json
COPY --from=build /app/apps/web/.next ./apps/web/.next
COPY --from=build /app/apps/web/public ./apps/web/public
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/web/node_modules ./apps/web/node_modules
# Deployment verification: the staging gateway runs this probe inside
# the container during activation to prove the signed worker dispatch
# before the deployment is accepted.
COPY apps/web/scripts/worker-dispatch-probe.mjs /app/scripts/worker-dispatch-probe.mjs

# Persistent upload/artifact storage mount point.
#
# Created as node:node (uid/gid 1000) so the application user can write to it.
# When the named volume `orba_uploads_data` is first mounted here, Docker seeds
# the empty volume with this directory's contents AND ownership, which is what
# makes the volume writable by uid 1000 without any privileged init container or
# a blanket chmod of /app. Runs while still root, before USER node below.
RUN mkdir -p /data/uploads /data/projects && chown -R node:node /data

WORKDIR /app/apps/web
USER node
EXPOSE 3000
# Run the installed Next.js binary directly. The previous CMD
# (["pnpm", "start"]) made the runtime invoke Corepack, which downloads
# the package manager on startup and therefore fails without network
# access; the "start" script it resolved to is exactly `next start`, so
# this preserves the startup behavior with no runtime package-manager
# resolution.
CMD ["node", "node_modules/next/dist/bin/next", "start"]

