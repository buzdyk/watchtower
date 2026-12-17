# 0038. A chat is its own entity, not a watch

> [ADR 0043](0043-watch-tower-has-no-release-checks.md) removes the tool `record_check` that this ADR names.

Status: accepted
Date: 2026-11-14

## Context

[ADR 0011](0011-chats-run-in-the-primary-checkout.md) makes a chat a watch that starts without an
issue. After [ADR 0037](0037-a-chat-takes-no-issue.md), a chat has no issue, no PR, no handoff and
no merge. It is still a watch row with runs of kind `chat`, Mark done, Reopen and the watch page.
The code tells a chat apart from a watch in many places: `isChat`, `requireChatFits`, "a watch with
no issue is a chat", and the chat branches of claim and resume.

## Decision

- A chat is a row of its own table `chats`: `id`, `team`, `startedBy`, `createdAt` and `closedAt`.
  Its routes are under `/chats`.
- A chat records the extraction or the ask whose Chat started it: `extractionId` or `askId`. At
  most one of the two is set. An extraction or an ask has one chat at most.
- A chat has runs of kind `chat`, messages, extractions, searches and suggestions. These rows and
  the asks have a `chat_id` next to `watch_id`, and exactly one of the two is set. A chat run has
  no `record_ask`, so only the asks of a moved chat have a `chat_id`. The runner claims chat runs
  from the one run queue. The chat runs and the watch runs use the same wakeup path.
- The run of a chat has the `watchtower` tools `search_web`, `record_extraction` and
  `suggest_issues` only. The person is in the chat, so the agent asks in its reply. The run of a
  chat has no `ask_question`, `record_decision`, `link_adr`, `record_ask`, `record_check` or review
  tools.
- A chat starts watches: the Start button of a suggestion card, and Scope and Dev of an extraction.
  A watch always has an issue, apart from an ops watch and a check watch.
- Close and Open replace Mark done and Reopen for a chat. Close refuses while the chat run is
  queued, running or interrupted. Close acks each unacked wakeup of the chat with delivered false,
  and dismisses the open questions of the chat (a moved chat can have them). Open resumes no run;
  an unread message waits again. Unfiled extractions stay in the inbox and do not block Close.
  Close does not ack a `file-extraction` wakeup. It stays pending, so Close drops no filing that
  the user started.
- [ADR 0011](0011-chats-run-in-the-primary-checkout.md) (the primary checkout and the setup of the
  session, apart from the `watchtower` tools), [ADR 0019](0019-chats-are-read-only.md) (read-only,
  more than one open chat) and
  [ADR 0030](0030-a-search-session-reads-the-web-for-scoping-runs-and-chats.md) (`search_web`)
  stay as they are.

Rejected:

- Own tables for each row of a chat: runs, messages, extractions, searches and suggestions. These
  tables copy the code of claim, wakeup, stop and filing.
- A chat row that owns a hidden watch. The code still tells the two apart.

## Consequences

- A migration moves each chat, and each watch with no issue that is not an ops watch or a check
  watch, to `chats`, with the same id. It sets `chat_id` on the rows of the moved chats, the asks
  too. The questions of the moved chats stay as records. A sighting that points at a moved chat
  keeps its status `watched`, as [ADR 0037](0037-a-chat-takes-no-issue.md) decides, and the
  migration sets its `watch_id` to null.
- The migration sets the kind of each run of the moved chats to `chat`. Some of these runs have the
  kind `scoping` or no kind, from before ADR 0011.
- A new `watchtower` tool for the run of a chat needs a change to this ADR.

## Related

- ADRs: [0011](0011-chats-run-in-the-primary-checkout.md), [0019](0019-chats-are-read-only.md),
  [0030](0030-a-search-session-reads-the-web-for-scoping-runs-and-chats.md),
  [0037](0037-a-chat-takes-no-issue.md).
