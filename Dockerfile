FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY index.html tsconfig.json vite.config.ts .oxlintrc.json ./
COPY public ./public
COPY src ./src
COPY server ./server
COPY tools ./tools
COPY scripts/db-maintenance.mjs ./scripts/db-maintenance.mjs
RUN pnpm lint && pnpm test && pnpm build
RUN pnpm prune --prod && rm -rf server/*.test.ts server/fixtures

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/semyonfox/fox-focus" \
      org.opencontainers.image.description="A self-hosted task and calendar workspace"
ARG SENTRY_RELEASE=
ENV NODE_ENV=production PORT=8789 DATA_DIR=/data SENTRY_RELEASE=$SENTRY_RELEASE
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/src ./src
COPY --from=build --chown=node:node /app/scripts ./scripts
COPY --from=build --chown=node:node /app/package.json ./package.json
USER node
EXPOSE 8789
CMD ["node", "--import", "./server/instrument.ts", "server/index.ts"]
