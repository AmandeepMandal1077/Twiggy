FROM node:24-alpine AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY eval/package.json eval/
RUN pnpm install --frozen-lockfile

FROM base AS dev
COPY . .
RUN pnpm --filter @twiggy/shared build
EXPOSE 3000
CMD ["sh", "-c", "pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/web dev --hostname 0.0.0.0 --port 3000"]

FROM base AS builder
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ARG API_URL=http://api:3001
ENV API_URL=$API_URL
RUN pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/web build

FROM node:24-alpine AS prod
WORKDIR /app
COPY --from=builder /app ./
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
