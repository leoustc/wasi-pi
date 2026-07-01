FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    openssh-client \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /runtime

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY runtime/linux-wasm/guest-agent.js /runtime/guest-agent.js

ENV NODE_ENV=production
ENTRYPOINT ["node", "/runtime/guest-agent.js"]
