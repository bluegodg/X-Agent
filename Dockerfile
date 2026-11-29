FROM node:24.13.0-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json AGENT-ICON-NOTICES.txt ./
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests
RUN pnpm build

FROM node:24.13.0-bookworm-slim
WORKDIR /app
RUN npm install --global pnpm@11.28.5
COPY --from=build /app/package.json ./
COPY LICENSE AGENT-ICON-NOTICES.txt ./
COPY --from=build /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /state /activation /node-state /workspace/inbox /workspace/output && chown -R node:node /state /activation /node-state /workspace
USER node
ENV X_AGENT_HOST=0.0.0.0 X_AGENT_NEXT_PORT=4312 X_AGENT_NEXT_DATA_DIR=/state X_AGENT_ACTIVATION_DIR=/activation X_AGENT_READ_ROOT=/workspace/inbox X_AGENT_NEXT_ARTIFACT_ROOT=/state/artifacts
EXPOSE 4312
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4312/health').then(r=>r.json()).then(h=>{if(!h.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/src/runtime/main.js"]
