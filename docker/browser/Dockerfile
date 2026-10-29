# Playwright browser server for screenshots and e2e specs (the watchtower-browser service).
# The base image has the browsers and their system libraries. This adds a sans-serif font with a
# bold face, and the Playwright package, so the server starts without a download. A client must use
# the same Playwright version.
# server.js launches Chromium only, with the app origin as a secure context.
ARG PLAYWRIGHT_VERSION=1.56.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
# WT-566: system-ui falls back to sans-serif. Without DejaVu Sans, sans-serif is WenQuanYi Zen Hei,
# which has no bold face, so bold text shows at regular weight. DejaVu Sans has a bold face.
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && style="$(fc-match -f '%{style}' 'system-ui:bold')" \
    && echo "system-ui:bold -> $(fc-match 'system-ui:bold')" \
    && case "$style" in *Bold*) ;; *) echo "system-ui:bold has no Bold face: $style" >&2; exit 1 ;; esac
WORKDIR /srv
RUN npm install --no-save playwright@${PLAYWRIGHT_VERSION}
COPY server.js .
CMD ["node", "server.js"]
