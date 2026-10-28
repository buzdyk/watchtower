# Playwright browser server for screenshots and e2e specs (the watchtower-browser service).
# The base image has the browsers and their system libraries. This adds the Playwright package,
# so the server starts without a download. A client must use the same Playwright version.
# server.js launches Chromium only, with the app origin as a secure context.
ARG PLAYWRIGHT_VERSION=1.56.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
WORKDIR /srv
RUN npm install --no-save playwright@${PLAYWRIGHT_VERSION}
COPY server.js .
CMD ["node", "server.js"]
