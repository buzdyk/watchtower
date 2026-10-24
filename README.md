# Watch Tower

Web app, API and agent runner for the decision loop in [ADR 0002](https://github.com/buzdyk/nestscout/blob/main/docs/adrs/0002-watch-tower-web-app-is-the-decision-surface.md).
The stack is TypeScript ([ADR 0005](https://github.com/buzdyk/nestscout/blob/main/docs/adrs/0005-watch-tower-is-full-typescript.md)). The store is SQLite.

| Package | What | Port |
|---|---|---|
| `packages/contract` | zod schemas and the typed API client. The other packages use it. | |
| `packages/api` | HTTP API (Hono) and the SQLite store (drizzle) | 8100 |
| `packages/web` | Web app (React, Vite): inbox, decisions, agents | 4800 |
| `packages/runner` | Starts and resumes Agent SDK sessions with the `watchtower` tools and the read-only Linear tools | |

## Run

The API token is optional. Without `WATCHTOWER_TOKEN`, the API accepts every request, and access depends on who can reach port 4800 (the devcontainer and the tailnet). To turn auth on, set `WATCHTOWER_TOKEN` in `.env`. The API, the web app proxy and the runner then use the same token.

With compose:

```sh
docker compose up -d --build
```

Or in the devcontainer:

```sh
pnpm install
pnpm dev:api
pnpm dev:web      # proxies /api to the API, and adds the token when one is set
```

Open http://localhost:4800. The SQLite file is `.data/watchtower.db`. Compose and `pnpm dev:api` use the same file, so run one or the other.

The runner runs in the devcontainer, because it needs the repo and the Claude login:

```sh
pnpm dev:runner serve                                              # resume sessions on answers
pnpm dev:runner start --issue WT-12 --kind scoping --prompt "..."  # start one session
```

## Check

```sh
pnpm typecheck
pnpm test
```
