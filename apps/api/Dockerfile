# Stage 1 (build): installs all workspace dependencies (including devDependencies)
# and compiles TypeScript for packages/shared and apps/api. Keeping build tools
# here prevents them from bloating the final production image.
FROM node:26-slim AS build

WORKDIR /app

# Copy workspace manifests and lockfile first so npm ci is cached unless dependencies change.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/auth/package.json ./packages/auth/
COPY packages/db/package.json ./packages/db/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/

RUN npm ci

# Copy only the sources needed for packages/shared and apps/api, then compile.
COPY packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src
COPY apps/api/tsconfig.json ./apps/api/
COPY apps/api/src ./apps/api/src

RUN npm run build --workspace=packages/shared && npm run build --workspace=apps/api

# Stage 2 (runtime): minimal production image with only production dependencies,
# compiled JS output, and a non-root user. No TypeScript compiler or source files.
FROM node:26-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/auth/package.json ./packages/auth/
COPY packages/db/package.json ./packages/db/
COPY apps/api/package.json ./apps/api/
COPY apps/worker/package.json ./apps/worker/

RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/apps/api/dist ./apps/api/dist

# Drop root privileges before running the application.
USER node

# Start node directly (not via npm) so SIGTERM is delivered to PID 1 for graceful shutdown.
CMD ["node", "apps/api/dist/index.js"]
