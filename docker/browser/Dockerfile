# Playwright browser server for screenshots and e2e specs (the watchtower-browser service).
# The base image has the browsers and their system libraries. This adds the Playwright package,
# so the server starts without a download. A client must use the same Playwright version.
ARG PLAYWRIGHT_VERSION=1.56.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
RUN npm install --global playwright@${PLAYWRIGHT_VERSION}
CMD ["playwright", "run-server", "--port", "3000", "--host", "0.0.0.0"]
