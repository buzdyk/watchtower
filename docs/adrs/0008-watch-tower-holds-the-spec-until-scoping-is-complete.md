# 0008. Watch Tower holds the spec until scoping is complete

[ADR 0020](0020-the-publish-queues-the-dev-runs.md) changes the gate of the user: with `dev_after_scoping: auto`, the gate is the setting, and the publish queues the dev runs.

Status: accepted
Date: 2026-10-24

## Context

[ADR 0002](0002-watch-tower-web-app-is-the-decision-surface.md) says that the scoping agent
writes the spec into the Linear issue. A scoping run changes the spec many times before the
user agrees with it. The user steers the run in a chat and through `ask_question`. Linear
shows each write to the people and agents that read the issue. This includes a draft that is
not complete.

## Decision

- During scoping, Watch Tower holds the spec draft and the chat. Linear becomes the source of
  truth for the spec at the publish.
- The agent saves the draft in Watch Tower. The runner writes the draft to Linear at the publish.
  This publish makes no model call.
- A clean draft publishes at the end of the turn of its run, with no click. A clean draft has the
  spec of the root, no problems, no open questions and no chat message that waits for the agent.
  The user publishes any other draft with "Scoping complete". The gate of the user is the start of
  the dev run, not the publish.
- The chat and `ask_question` both stay. Every question and answer of a scoping run is a
  question in Watch Tower, with a status: open, answered or dropped.
- A decision that the chat settles is recorded as an answered question. Thus the decision log
  has all the decisions of the run.
- The chat stays in Watch Tower. Linear comments log answers and decisions only.
- Only the agent changes the draft. The user steers in the chat.
- An epic is a parent issue and its sub-issues. A single issue is an epic without children. One
  run scopes the whole epic.
- Scoping can add, split, rewrite and cancel children. Nothing changes in Linear until the
  publish.
- The publish is for the whole epic at once.
- Hand scoping in Claude Code also goes through Watch Tower. Drafts and questions go through the
  standalone MCP server (WT-26). The publish starts from the scoping page.
- The publish writes nothing when an issue changed in Linear after the run read it.

## Consequences

- Watch Tower will need a store for spec drafts, per issue of an epic, and a scoping page with a
  "Scoping complete" action.
- Linear shows no spec draft of a scoping run. An issue in Scoping has the spec of the
  last publish, or no spec.
- A change in Linear to an issue of the epic during a run blocks the publish.
- Hand scoping needs the standalone MCP server (WT-26).
- A change to who writes the spec to Linear, or when, needs a new ADR.

## Related

- ADRs: [0002](0002-watch-tower-web-app-is-the-decision-surface.md),
  [0003](0003-workflow-statuses.md), [0004](0004-watch-tower-owns-the-agent-message-store-and-api.md).
- Issues: WT-74, WT-26 (standalone MCP server).
