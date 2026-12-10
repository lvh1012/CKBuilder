# Multi-stage Dockerfile for @autopay/demo-api (Render Free / Docker / PaaS)
# Build context: ./capstone/src
FROM node:22-alpine AS builder

WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/tsconfig.json packages/sdk/
COPY demo-api/package.json demo-api/tsconfig.json demo-api/
COPY keeper/package.json keeper/
COPY app/package.json app/

RUN pnpm install --frozen-lockfile --filter @autopay/demo-api...

COPY packages/sdk/src packages/sdk/src
COPY demo-api/src demo-api/src

RUN pnpm --filter @autopay/sdk build && pnpm --filter @autopay/demo-api build

FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4020

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/sdk/package.json packages/sdk/
COPY demo-api/package.json demo-api/
COPY keeper/package.json keeper/
COPY app/package.json app/

RUN pnpm install --prod --frozen-lockfile --filter @autopay/demo-api...

COPY --from=builder /workspace/packages/sdk/dist packages/sdk/dist
COPY --from=builder /workspace/demo-api/dist demo-api/dist

RUN chown -R node:node /app
USER node

EXPOSE 4020

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4020) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "demo-api/dist/cli.js"]
