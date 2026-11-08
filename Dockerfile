# Dev image for the Watch Tower API and web app. Compose mounts the source over /app, so the image
# holds only the packages. The build reads only the files that the COPY lines name.
FROM node:22-slim

RUN npm install -g pnpm@12.15.0

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The patches that patchedDependencies of pnpm-workspace.yaml names.
COPY patches/ patches/
COPY packages/contract/package.json packages/contract/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/runner/package.json packages/runner/
# The runner runs in the devcontainer, not here.
RUN pnpm install --frozen-lockfile --filter "@watchtower/api..." --filter "@watchtower/web..."
