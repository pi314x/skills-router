# skill-router, TypeScript build. Build from the repo root so skills/ is in the context:
#   docker build -f ts-mcp-server/Dockerfile -t skill-router-ts .
FROM node:22-slim AS build
WORKDIR /app
COPY ts-mcp-server/package.json ts-mcp-server/package-lock.json ./
RUN npm ci
COPY ts-mcp-server/tsconfig.json ts-mcp-server/tsconfig.build.json ./
COPY ts-mcp-server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The example catalog. Mount your own over /skills rather than rebuilding.
COPY skills/ /skills/

# Non-root: nothing here writes to the filesystem.
USER node

# 0.0.0.0 because the container's own loopback is unreachable from outside it; the
# boundary is the published port and whatever proxy sits in front. The Host/Origin
# allow-lists still apply — set MCP_ALLOWED_HOSTS/ORIGINS to the hostname clients use.
ENV MCP_HOST=0.0.0.0 \
    MCP_PORT=8001 \
    MCP_PATH=/mcp \
    SKILLS_DIR=/skills

EXPOSE 8001

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8001/health',{headers:{host:'127.0.0.1:8001'}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["node", "dist/server.js"]
