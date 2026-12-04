# Stage 1 (build): install workspace dependencies, build @grader/shared, and build Next.js standalone output.
FROM node:26-slim AS build

WORKDIR /app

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

COPY packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src
COPY apps/dashboard/tsconfig.json apps/dashboard/next.config.ts ./apps/dashboard/
COPY apps/dashboard/src ./apps/dashboard/src

RUN npm run build --workspace=packages/shared \
  && npm run build --workspace=apps/dashboard

# Stage 2 (runtime): minimal Next.js standalone server running as non-root user.
FROM node:26-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
ENV HOSTNAME=0.0.0.0

COPY --from=build /app/apps/dashboard/.next/standalone ./
COPY --from=build /app/apps/dashboard/.next/static ./apps/dashboard/.next/static

USER node

CMD ["node", "apps/dashboard/server.js"]
