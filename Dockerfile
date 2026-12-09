FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/cli/package.json packages/cli/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter web build && pnpm --filter @caseloop/server build && pnpm --filter @caseloop/server deploy --legacy --prod /out

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATABASE_PATH=/data/caseloop.db MIGRATIONS_DIR=/app/drizzle STATIC_DIR=/app/public
WORKDIR /app
COPY --from=build /out/ ./
COPY --from=build /repo/packages/server/dist ./dist
COPY --from=build /repo/packages/core/drizzle ./drizzle
COPY --from=build /repo/packages/web/dist ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "dist/index.js"]
