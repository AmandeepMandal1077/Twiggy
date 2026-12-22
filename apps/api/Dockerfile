FROM node:22-alpine AS dev
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @twiggy/shared build
EXPOSE 3001
CMD ["sh", "-c", "pnpm --filter @twiggy/shared build && pnpm --filter @twiggy/api dev"]
