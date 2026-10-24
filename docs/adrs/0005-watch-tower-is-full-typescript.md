# 0005. Watch Tower is full TypeScript

Status: accepted
Date: 2026-10-23

## Context

Watch Tower will have a web app, an HTTP API with a store, and an agent runner that starts and
resumes Agent SDK sessions ([ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md)).
The web app is TypeScript in all options. The `watchtower` tool input schemas and the API
payloads must stay the same shape
([ADR 0004](0004-watch-tower-owns-the-agent-message-store-and-api.md)). The Agent SDK
has a Python and a TypeScript version, and both support session resume and in-process MCP
servers. Agents will write most of the Watch Tower code.

## Decision

- The web app, the API and the runner will be TypeScript.
- One shared schema package will define each payload shape. The API, the `watchtower` tools and
  the web app will use it.
- The runner will use the TypeScript Agent SDK.
- Watch Tower will not use Effect now. The runner will be an isolated service. A later ADR can
  move the runner to Effect without a change to the API or the web app.
- Host model services (Whisper, local LLM, embeddings) stay out of this decision. Watch Tower
  reaches them over HTTP.

Rejected:

- Python for the API and runner, TypeScript for the web app: each payload shape would need two
  definitions or a codegen step.
- Effect in all parts from the start: it spreads into all code that it touches, and agents write
  plain TypeScript more reliably.

## Consequences

- A change to a payload shape is one change in the schema package.
- Nest Scout and Watch Tower can use different languages. They share no code.
- The runner code for polling, heartbeats, retries and resume will be plain TypeScript until an
  ADR moves it to Effect.

## Related

- Issues: WT-3 (runner), WT-16 (API, store, sessions), WT-20 (Agent SDK tools).
