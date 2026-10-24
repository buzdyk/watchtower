# 0004. Watch Tower owns the agent message store and API

Status: accepted
Date: 2026-10-23

## Context

[ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md) left open how messages travel
between agents and the web app: Linear agent sessions or a store of our own. Three kinds of
message travel between agents and the user, or between two agents: decision questions, PR review
findings and answers to those findings. Each kind can resume a paused agent session.

## Decision

- Watch Tower will have one HTTP API and one store. The web app and all agents will use them.
  The API will cover:
  - sessions: register, heartbeat, status;
  - questions: create, list, get, answer;
  - review findings: open a round on a PR at a pinned head sha, add findings, get a round;
  - review answers: answer a finding as fix, answer or file, in a thread.
- Agents will reach the API only through an in-process Agent SDK MCP server (`watchtower`
  tools). Agents will not call the API through raw HTTP. The runner, not the model, will supply
  the session ID.
- PR review findings and answers will live in Watch Tower. A round will reach GitHub only when it
  is posted as one review.
- An answer to a question and a complete set of answers to a review round will resume the waiting
  session through one resume signal.
- Linear agent sessions are not used. They do not hold review findings, and the web app is the
  decision surface.

## Consequences

- The tool input schemas and the API payloads must stay the same shape. A change to one is a
  change to the other.
- An agent that runs outside the runner (a plain Claude Code session) cannot use the API until
  the tools also ship as a standalone MCP server.
- GitHub shows a review round only after it is posted. The review loop between agents runs
  without it.
- Auto-merge reads the round state from Watch Tower, not from GitHub review threads.

## Related

- Issues: WT-16 (API, store, sessions), WT-17 (questions), WT-18 (review findings),
  WT-19 (review answers), WT-20 (Agent SDK tools).
