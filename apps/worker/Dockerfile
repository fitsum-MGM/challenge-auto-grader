# Stage 1 (build): installs all workspace dependencies (including devDependencies),
# generates the Prisma client, and compiles TypeScript for shared, auth, queue, db, and worker.
FROM node:26-slim AS build

WORKDIR /app

# Copy workspace manifests and lockfile first so npm ci is cached unless dependencies change.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/auth/package.json ./packages/auth/
COPY packages/github/package.json ./packages/github/
COPY packages/queue/package.json ./packages/queue/
COPY packages/runners/package.json ./packages/runners/
COPY packages/sandbox/package.json ./packages/sandbox/
COPY packages/scoring/package.json ./packages/scoring/
COPY packages/feedback/package.json ./packages/feedback/
COPY packages/similarity/package.json ./packages/similarity/
COPY packages/db/package.json ./packages/db/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/dashboard/package.json ./apps/dashboard/

RUN npm ci

# Copy sources needed for shared, auth, github, queue, sandbox, runners, db (including Prisma schema/config), and worker.
COPY packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src
COPY packages/auth/tsconfig.json ./packages/auth/
COPY packages/auth/src ./packages/auth/src
COPY packages/github/tsconfig.json ./packages/github/
COPY packages/github/src ./packages/github/src
COPY packages/queue/tsconfig.json ./packages/queue/
COPY packages/queue/src ./packages/queue/src
COPY packages/sandbox/tsconfig.json ./packages/sandbox/
COPY packages/sandbox/src ./packages/sandbox/src
COPY packages/runners/tsconfig.json ./packages/runners/
COPY packages/runners/src ./packages/runners/src
COPY packages/scoring/tsconfig.json ./packages/scoring/
COPY packages/scoring/src ./packages/scoring/src
COPY packages/feedback/tsconfig.json ./packages/feedback/
COPY packages/feedback/src ./packages/feedback/src
COPY packages/similarity/tsconfig.json ./packages/similarity/
COPY packages/similarity/src ./packages/similarity/src
COPY packages/db/tsconfig.json packages/db/prisma.config.ts ./packages/db/
COPY packages/db/prisma ./packages/db/prisma
COPY packages/db/src ./packages/db/src
COPY apps/worker/tsconfig.json ./apps/worker/
COPY apps/worker/src ./apps/worker/src

# Build in dependency order: shared, auth, github, queue, sandbox, runners, scoring -> db (after prisma generate) -> worker.
RUN npm run db:generate --workspace=packages/db \
  && npm run build --workspace=packages/shared --workspace=packages/auth --workspace=packages/github --workspace=packages/queue --workspace=packages/sandbox --workspace=packages/runners --workspace=packages/scoring --workspace=packages/feedback --workspace=packages/similarity \
  && npm run build --workspace=packages/db \
  && npm run build --workspace=apps/worker

# Stage 2 (runtime): minimal production image with only production dependencies,
# compiled JS output, and a non-root user. No TypeScript compiler or source files.
FROM node:26-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/auth/package.json ./packages/auth/
COPY packages/github/package.json ./packages/github/
COPY packages/queue/package.json ./packages/queue/
COPY packages/runners/package.json ./packages/runners/
COPY packages/sandbox/package.json ./packages/sandbox/
COPY packages/scoring/package.json ./packages/scoring/
COPY packages/feedback/package.json ./packages/feedback/
COPY packages/similarity/package.json ./packages/similarity/
COPY packages/db/package.json ./packages/db/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/
COPY apps/dashboard/package.json ./apps/dashboard/

RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/auth/dist ./packages/auth/dist
COPY --from=build /app/packages/github/dist ./packages/github/dist
COPY --from=build /app/packages/queue/dist ./packages/queue/dist
COPY --from=build /app/packages/sandbox/dist ./packages/sandbox/dist
COPY --from=build /app/packages/runners/dist ./packages/runners/dist
COPY --from=build /app/packages/scoring/dist ./packages/scoring/dist
COPY --from=build /app/packages/feedback/dist ./packages/feedback/dist
COPY --from=build /app/packages/similarity/dist ./packages/similarity/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/apps/worker/dist ./apps/worker/dist

# Drop root privileges before running the application.
USER node

# Start node directly (not via npm) so SIGTERM is delivered to PID 1 for graceful shutdown.
CMD ["node", "apps/worker/dist/index.js"]
