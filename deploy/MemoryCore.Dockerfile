FROM node:24.13.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /source
RUN git init && git remote add origin https://github.com/TencentCloud/TencentDB-Agent-Memory.git && git sparse-checkout init --cone && git sparse-checkout set MemoryCore && git fetch --depth=1 origin 2002196f2d7c22ea267cfcaf67c5a6fa861df681 && git checkout FETCH_HEAD
WORKDIR /source/MemoryCore
COPY deploy/memorycore-package-lock.json ./package-lock.json
RUN npm ci --ignore-scripts --legacy-peer-deps --no-audit --no-fund && mkdir /memory-state && chown node:node /memory-state
USER node
ENV TDAI_GATEWAY_CONFIG=/source/MemoryCore/tdai-gateway.standalone.yaml TDAI_DATA_DIR=/memory-state
EXPOSE 8420
CMD ["node", "--import", "tsx", "src/gateway/server.ts"]
