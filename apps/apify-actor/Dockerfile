FROM oven/bun:1.3.7-slim

WORKDIR /app
COPY package.json bun.lock tsconfig.json openapi.json ./
COPY LICENSE ./LICENSE
COPY packages ./packages
COPY apps ./apps
RUN bun install --frozen-lockfile --production && mkdir -p storage && chown bun:bun storage

USER bun
EXPOSE 4321
CMD ["bun", "apps/apify-actor/src/main.ts"]
