# 0019. Chats are read-only, and more than one chat can be open

[ADR 0038](0038-a-chat-is-its-own-entity-not-a-watch.md) makes a chat its own entity, not a watch. The read-only tools and more than one open chat stay as they are. The `watchtower` tools of a chat are `search_web`, `record_extraction` and `suggest_issues` only.

[ADR 0033](0033-each-team-has-its-own-devcontainer-runner-and-target-repo.md) gives each team its own runner, with one primary checkout. "The runner" is the runner of the team of the watch or the chat.

Status: accepted
Date: 2026-10-29

## Context

[ADR 0011](0011-chats-run-in-the-primary-checkout.md) gives a chat write access to the primary checkout of
the runner (`worktrees.root`, the clone at `WATCHTOWER_REPO`). A chat has the default Claude Code tools,
`Bash` included, and can commit on `main` and push `main`. Two runs that write in one checkout change the
same files and the same branch, so ADR 0011 keeps one chat open at a time.

The person uses chats to scope. Scoping needs reads of the repo and of Linear, not writes to the checkout.
One open chat at a time blocks scoping work that runs in parallel.

## Decision

- A chat has the built-in tools `Read`, `Glob` and `Grep` only. It has no `Edit`, `Write`, `NotebookEdit`,
  `Bash` or `Agent`. The runner sets the built-in tools of the session to this list and also disallows the
  write tools.
- A chat still works in `worktrees.root`, loads the user, project and local settings, and has the MCP
  servers of `.mcp.json`. The `linear` server of a chat still sends `LINEAR_TOKEN`.
- A chat loads the MCP servers of the settings, of plugins and of the claude.ai connectors. The runner does
  not set `strictMcpConfig` on a chat. A person leads a chat and uses the servers of their own settings.
  The built-in tools keep the checkout read-only. When one of these servers has a tool that writes files or
  runs commands, the person who adds the server is responsible for it.
- A chat gets no `GH_TOKEN`. With no `Bash`, a chat has no use for `gh` or git.
- A chat does not commit and does not push.
- More than one chat can be open. The api starts a chat and opens a done chat again with no check for
  other open chats.

Rejected:

- A worktree for each chat. It keeps write access, and each chat adds a checkout.
- `Bash` with deny rules for writes. A deny list does not make a shell read-only.
- `strictMcpConfig` on a chat. It removes the servers of the person.

## Consequences

- The person commits docs, ADRs and other changes on `main` by hand, or through a watch with an issue.
- A chat can still write to Linear through the `linear` server, when the person asks.
- A tool that writes files or runs commands, on one of the MCP servers that a chat loads (see Decision),
  gives a chat that write.
- A scoping run reads only the changes that a person or a merge made in the checkout, not the changes of a
  chat.
- The web app shows Chats as its own item of the nav, after the stages. On the Open filter of the Chats page, a New
  chat card is the first card, above the chats.

## Related

- ADRs: [0011](0011-chats-run-in-the-primary-checkout.md),
  [0012](0012-handoff-runs-and-chats-get-the-github-token.md).
