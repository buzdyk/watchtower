# Dev image for the Watch Tower API and web app. Compose mounts the source over /app, so the image
# holds only the packages. The build reads only the files that the COPY lines name.
FROM node:22-slim

# The user of the checkout: compose gives the uid and the gid that make exports, and runs the
# containers as that user. Then a file that the api or the web app writes in the checkout belongs to
# the user of the checkout, and git can unlink it (WT-842).
ARG WATCHTOWER_UID=1000
ARG WATCHTOWER_GID=1000

RUN npm install -g pnpm@12.15.0

# /app, its node_modules and HOME belong to that user: pnpm, the vite cache and tsx write there. The
# uid can have no entry in /etc/passwd, so HOME is set here. compose makes the anonymous node_modules
# volumes from these directories, with their owner. make up renews them, so the volumes of an old
# image, which belong to root, are not used.
RUN mkdir -p /app /home/watchtower && chown "$WATCHTOWER_UID:$WATCHTOWER_GID" /app /home/watchtower
ENV HOME=/home/watchtower
USER $WATCHTOWER_UID:$WATCHTOWER_GID

WORKDIR /app
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The patches that patchedDependencies of pnpm-workspace.yaml names.
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID patches/ patches/
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID packages/contract/package.json packages/contract/
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID packages/api/package.json packages/api/
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID packages/web/package.json packages/web/
COPY --chown=$WATCHTOWER_UID:$WATCHTOWER_GID packages/runner/package.json packages/runner/
# The runner runs in the devcontainer, not here.
RUN pnpm install --frozen-lockfile --filter "@watchtower/api..." --filter "@watchtower/web..."
