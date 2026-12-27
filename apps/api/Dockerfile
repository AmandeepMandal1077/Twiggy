FROM node:22-alpine AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
COPY eval/package.json eval/
RUN pnpm install --frozen-lockfile

FROM base AS dev
COPY . .
RUN pnpm --filter @twiggy/shared build
EXPOSE 3001
CMD ["sh", "-c", "pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/api dev"]

FROM base AS builder
COPY . .
RUN pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/api build

FROM node:22-alpine AS prod
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app ./
WORKDIR /app/apps/api
EXPOSE 3001
CMD ["node", "dist/index.js"]
