# 0037. A chat takes no issue

Status: accepted
Date: 2026-11-14

## Context

[ADR 0011](0011-chats-run-in-the-primary-checkout.md) lets a watch without an issue take one Linear
issue through `POST /watches/:id/issue`. A chat with an issue holds the issue: `requireNoOpenWatch`
refuses a scoping watch or a dev watch on the issue while the chat is open. The runs and the questions
of the chat take the issue, and the runner gives the chat an issue line in its prompt.

A chat reads the primary checkout and writes nothing ([ADR 0019](0019-chats-are-read-only.md)). A chat
on an issue cannot scope or build the issue. The dev run of the issue starts only in a new watch, after
Mark done of the chat.

## Decision

A chat takes no issue. The api has no route that puts an issue on a watch after its start. A watch gets
its issue only at its start.

A chat starts separate watches on an issue: the Start button of a `suggest_issues` card, and Scope and
Dev of an extraction.

A migration clears the issue of each chat that has one: of the watch, of its runs and of its questions.
The sightings that the link set to `watched` keep their status. The migration clears their watch, so the
process map links the page of the issue, not the page of the chat. A move of the issue to another team does
not delete such a sighting: `deleteWatchedSightingsOf` deletes only a watched sighting that has a watch.

Rejected:

- Keep the link and let a dev run start in the chat. A chat is read-only (ADR 0019).
- Set the sightings back to `open` in the migration. The inbox then shows again an issue that the user
  decided on. The sighting of an issue whose watch is done also stays `watched`.

## Consequences

- A scoping watch or a dev watch on an issue starts while a chat is open.
- The runner has no issue line and no issue note for a chat.
- A done chat that had an issue reopens as a chat with no issue.

## Related

- ADRs: [0011](0011-chats-run-in-the-primary-checkout.md), [0019](0019-chats-are-read-only.md), [0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md).
