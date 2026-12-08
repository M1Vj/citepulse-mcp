FROM oven/bun:1.3.7-slim

LABEL org.opencontainers.image.source="https://github.com/M1Vj/citepulse-mcp"
LABEL org.opencontainers.image.licenses="MIT"
LABEL io.modelcontextprotocol.server.name="io.github.M1Vj/citepulse-mcp"

WORKDIR /app
COPY package.json bun.lock tsconfig.json openapi.json ./
COPY LICENSE ./LICENSE
COPY packages ./packages
COPY apps ./apps
RUN bun install --frozen-lockfile --production

USER bun
ENTRYPOINT ["bun", "apps/cli/src/cli.ts", "mcp-stdio"]
