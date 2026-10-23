# Dev image for the Watch Tower API and web app. Compose mounts the source over /app.
FROM node:22-slim

# Build tools for better-sqlite3 when no prebuilt binary matches.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.15.0

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contract/package.json packages/contract/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/runner/package.json packages/runner/
# The runner runs in the devcontainer, not here.
RUN pnpm install --frozen-lockfile --filter "@watchtower/api..." --filter "@watchtower/web..."
COPY . .
